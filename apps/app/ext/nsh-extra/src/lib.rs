//! Keep the upstream Push implementation shared with citame-fcm. The published 0.10.1
//! module omits the nsh-engine dev dependency required by its registry test.
use nsh_core::prelude::*;
use upstream::parts;

#[native_module("nsh-extra")]
fn native(registry: &mut Registry) {
    parts::push(registry);
}

#[cfg(all(test, feature = "push"))]
mod tests {
    use nsh_core::element::Registry;

    #[test]
    fn push_is_a_host_part() {
        assert!(nsh_engine::HOST_PARTS.contains(&"extra-push"));
        assert_eq!(super::registry().provided(), ["extra-push"]);
        let mut set = Registry::ui_set("nsh-extra");
        super::parts::push(&mut set);
        assert_eq!(set.provided(), ["extra-push"]);
    }
}
