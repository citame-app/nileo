//! The binding on Android: Firebase's token through `FirebaseMessaging.getToken()`, new tokens and
//! the messages that arrive in front through `app.citame.fcm.CitameMessagingService`.
//!
//! Firebase starts with the app (its content provider) from the resources
//! `citame-firebase-config.aar` carries. The binding is set only when they are there, so a package
//! built without `google-services.json` keeps `Push.available()` false.

use std::sync::{Arc, Mutex};

use nsh::{
    jni::{
        JNIEnv,
        errors::Result as JniResult,
        objects::{JClass, JObject, JString, JValue},
        sys::jint,
    },
    proxy::{self, Proxy},
};
use nsh_extra::push::{self, DeviceToken, PushProvider, RemoteNotification};

/// The resource Google's Gradle plugin would make from `google-services.json`, which
/// `scripts/android-libs.ts` puts in the package.
const APP_ID_RESOURCE: &str = "google_app_id";

/// Sets the binding when the package carries a Firebase configuration.
pub(crate) fn install() {
    match nsh::with_env(configured) {
        Ok(true) => push::set_provider(Some(Arc::new(Fcm))),
        Ok(false) => log::info!(
            "citame-fcm: the package has no Firebase configuration (google-services.json), push is off"
        ),
        Err(error) => log::error!("citame-fcm: cannot read the Firebase configuration: {error}"),
    }
}

/// The application's `Context`, a global reference NSH keeps for the life of the process.
fn context() -> JObject<'static> {
    // SAFETY: NSH sets it when the first `NshView` is made, before a module's code runs.
    unsafe { JObject::from_raw(ndk_context::android_context().context().cast()) }
}

/// Whether the package has the `google_app_id` string resource.
fn configured(env: &mut JNIEnv<'_>) -> JniResult<bool> {
    let context = context();
    let resources = env
        .call_method(&context, "getResources", "()Landroid/content/res/Resources;", &[])?
        .l()?;
    let package = env.call_method(&context, "getPackageName", "()Ljava/lang/String;", &[])?.l()?;
    let name = env.new_string(APP_ID_RESOURCE)?;
    let kind = env.new_string("string")?;
    let id = env
        .call_method(
            &resources,
            "getIdentifier",
            "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)I",
            &[JValue::Object(&name), JValue::Object(&kind), JValue::Object(&package)],
        )?
        .i()?;
    Ok(id != 0)
}

/// A class of the app's (Firebase's, the glue's), from any thread: a thread Rust started finds
/// only the system's through `FindClass`.
fn app_class<'local>(env: &mut JNIEnv<'local>, name: &str) -> JniResult<JClass<'local>> {
    let loader = env
        .call_method(context(), "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
        .l()?;
    let name = env.new_string(name)?;
    let class = env
        .call_method(
            &loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&name)],
        )?
        .l()?;
    Ok(JClass::from(class))
}

/// The listener of the token request under way, kept until it answers.
static LISTENER: Mutex<Option<Proxy>> = Mutex::new(None);

struct Fcm;

impl PushProvider for Fcm {
    fn register(&self) {
        if let Err(error) = nsh::with_env(request_token) {
            push::provide_registration_failure(&format!("Firebase did not take the request: {error}"));
        }
    }
}

/// `FirebaseMessaging.getInstance().getToken()`, answered through `provide_token` (or the failure).
fn request_token(env: &mut JNIEnv<'_>) -> JniResult<()> {
    // The notices' channel exists before the first notification Firebase shows.
    let service = app_class(env, "app.citame.fcm.CitameMessagingService")?;
    env.call_static_method(
        &service,
        "ensureChannel",
        "(Landroid/content/Context;)V",
        &[JValue::Object(&context())],
    )?;

    let messaging_class = app_class(env, "com.google.firebase.messaging.FirebaseMessaging")?;
    let messaging = env
        .call_static_method(
            &messaging_class,
            "getInstance",
            "()Lcom/google/firebase/messaging/FirebaseMessaging;",
            &[],
        )?
        .l()?;
    let task = env
        .call_method(&messaging, "getToken", "()Lcom/google/android/gms/tasks/Task;", &[])?
        .l()?;
    let listener =
        proxy::implement(env, &["com.google.android.gms.tasks.OnCompleteListener"], |env, method, args| {
            if method == "onComplete" {
                let task = env.get_object_array_element(args, 0)?;
                match completed_token(env, &task) {
                    Ok(Ok(token)) => push::provide_token(DeviceToken::from_string(token)),
                    Ok(Err(reason)) => push::provide_registration_failure(&reason),
                    Err(error) => push::provide_registration_failure(&error.to_string()),
                }
                LISTENER.lock().unwrap_or_else(|e| e.into_inner()).take();
            }
            Ok(None)
        })?;
    env.call_method(
        &task,
        "addOnCompleteListener",
        "(Lcom/google/android/gms/tasks/OnCompleteListener;)Lcom/google/android/gms/tasks/Task;",
        &[JValue::Object(listener.as_obj())],
    )?;
    *LISTENER.lock().unwrap_or_else(|e| e.into_inner()) = Some(listener);
    Ok(())
}

/// The token a finished `getToken` task gave, or why it failed.
fn completed_token(env: &mut JNIEnv<'_>, task: &JObject<'_>) -> JniResult<Result<String, String>> {
    if env.call_method(task, "isSuccessful", "()Z", &[])?.z()? {
        let token = env.call_method(task, "getResult", "()Ljava/lang/Object;", &[])?.l()?;
        if token.is_null() {
            return Ok(Err("Firebase gave no token".into()));
        }
        return Ok(Ok(env.get_string(&JString::from(token))?.into()));
    }
    let exception = env.call_method(task, "getException", "()Ljava/lang/Exception;", &[])?.l()?;
    if exception.is_null() {
        return Ok(Err("the token request was cancelled".into()));
    }
    let text = env.call_method(&exception, "toString", "()Ljava/lang/String;", &[])?.l()?;
    Ok(Err(env.get_string(&JString::from(text))?.into()))
}

/// `CitameMessagingService.nativeToken`: Firebase gave the device a new token.
#[unsafe(no_mangle)]
extern "system" fn Java_app_citame_fcm_CitameMessagingService_nativeToken(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    token: JString<'_>,
) {
    match env.get_string(&token) {
        Ok(token) => push::provide_token(DeviceToken::from_string(String::from(token))),
        Err(error) => log::error!("citame-fcm: unreadable token: {error}"),
    }
}

/// `CitameMessagingService.nativeMessage`: a message arrived while the app is in front. Answers
/// whether the service shows its notification (bit 0), as `Push`'s foreground presentation says.
#[unsafe(no_mangle)]
extern "system" fn Java_app_citame_fcm_CitameMessagingService_nativeMessage(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    id: JString<'_>,
    data: JString<'_>,
) -> jint {
    let read = |env: &mut JNIEnv<'_>, s: &JString<'_>| -> String {
        env.get_string(s).map(String::from).unwrap_or_default()
    };
    let id = read(&mut env, &id);
    let data = read(&mut env, &data);
    let presentation =
        push::provide_notification(RemoteNotification::new(id, "", crate::payload(&data)));
    jint::from(presentation.banner || presentation.list)
}

pub(crate) fn verify_certificate() -> Result<(), String> {
    nsh::with_env(|env| {
        let activity = app_class(env, "app.citame.fcm.CertificateActivity")?;
        env.call_static_method(
            activity, "open", "(Landroid/content/Context;)V", &[JValue::Object(&context())],
        )?;
        Ok(())
    }).map_err(|_| "Certificate picker unavailable".to_string())
}
