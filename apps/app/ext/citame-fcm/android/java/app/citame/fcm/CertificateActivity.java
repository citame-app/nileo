package app.citame.fcm;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.security.KeyChain;
import java.security.*;
import java.security.cert.X509Certificate;
import java.security.interfaces.RSAPublicKey;
import java.util.Locale;

// No caller-controlled data is signed. Neither the proof nor the alias leaves this activity.
public final class CertificateActivity extends Activity {
    public static void open(Context context) {
        context.startActivity(new Intent(context, CertificateActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
    }

    private boolean spanish() { return Locale.getDefault().getLanguage().equals("es"); }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        if (state != null) { finish(); return; }
        KeyChain.choosePrivateKeyAlias(this, alias -> {
            if (alias == null) { runOnUiThread(this::finish); return; }
            new Thread(() -> verify(alias)).start();
        }, new String[]{"RSA"}, null, null, -1, null);
    }

    private void verify(String alias) {
        try {
            X509Certificate cert = KeyChain.getCertificateChain(this, alias)[0];
            cert.checkValidity();
            RSAPublicKey publicKey = (RSAPublicKey)cert.getPublicKey();
            if (publicKey.getModulus().bitLength() < 2048 || cert.getBasicConstraints() >= 0)
                throw new GeneralSecurityException();
            byte[] challenge = new byte[32];
            new SecureRandom().nextBytes(challenge);
            Signature proof = Signature.getInstance("SHA256withRSA");
            proof.initSign(KeyChain.getPrivateKey(this, alias));
            proof.update(challenge);
            byte[] signature = proof.sign();
            Signature verifier = Signature.getInstance("SHA256withRSA");
            verifier.initVerify(publicKey);
            verifier.update(challenge);
            if (!verifier.verify(signature)) throw new GeneralSecurityException();
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(cert.getEncoded());
            StringBuilder id = new StringBuilder();
            for (int i = 26; i < 32; ++i) id.append(String.format(Locale.ROOT, "%02X", digest[i]));
            show((spanish() ? "Firma local comprobada. No se ha enviado la clave al servidor." :
                "Local signature verified. The key was not sent to the server.") + "\nSHA-256 …" + id);
        } catch (Exception e) {
            show(spanish() ? "No se pudo verificar la firma local." : "Local signature verification failed.");
        }
    }

    private void show(String message) {
        runOnUiThread(() -> {
            if (isFinishing() || isDestroyed()) return;
            new AlertDialog.Builder(this).setTitle("Nileo").setMessage(message)
                .setPositiveButton(android.R.string.ok, null).setOnDismissListener(d -> finish()).show();
        });
    }
}
