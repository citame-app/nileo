//! The terminal of a counter method and the payment notifications. Online only: the server checks
//! each address and gives its signing secret once.
use super::*;
use crate::billing::connections::{
    HookChange, HookTest, NewPaymentHook, PaymentHook, TerminalConnection, endpoint_url,
};
use uuid::Uuid;

const HOOKS: &str = "/admin/commerce/payment-hooks";

fn same_hook(hook: PaymentHook, id: Uuid) -> Result<PaymentHook, TransportError> {
    if hook.id == id {
        Ok(hook)
    } else {
        Err(TransportError::Server(
            "Unexpected notification acknowledgement".into(),
        ))
    }
}

impl HttpTransport {
    pub fn terminal_connection(&self, method: Uuid) -> Result<TerminalConnection, TransportError> {
        let path = format!("/admin/commerce/counter-methods/{method}/terminal");
        read_response(self.get(&self.agent, &path, None)?, false)
    }

    /// Connects the method or changes its address; `rotate` replaces the signing secret.
    pub fn connect_terminal(
        &self,
        method: Uuid,
        url: &str,
        rotate: bool,
    ) -> Result<TerminalConnection, TransportError> {
        let url = endpoint_url(url)
            .ok_or_else(|| TransportError::BadRequest("Write a complete address".into()))?;
        let mut input = serde_json::json!({ "url": url });
        if rotate {
            input["rotateSecret"] = true.into();
        }
        self.put_json(
            &format!("/admin/commerce/counter-methods/{method}/terminal"),
            &input,
        )
    }

    pub fn disconnect_terminal(&self, method: Uuid) -> Result<(), TransportError> {
        let _: serde_json::Value = self.delete_json(&format!(
            "/admin/commerce/counter-methods/{method}/terminal"
        ))?;
        Ok(())
    }

    pub fn test_terminal(&self, method: Uuid) -> Result<HookTest, TransportError> {
        self.post_json(
            &format!("/admin/commerce/counter-methods/{method}/terminal/test"),
            &serde_json::json!({}),
        )
    }

    pub fn payment_hooks(&self) -> Result<Vec<PaymentHook>, TransportError> {
        #[derive(serde::Deserialize)]
        struct List {
            hooks: Vec<PaymentHook>,
        }
        let list: List = read_response(self.get(&self.agent, HOOKS, None)?, false)?;
        Ok(list.hooks)
    }

    pub fn create_payment_hook(
        &self,
        hook: &NewPaymentHook,
    ) -> Result<PaymentHook, TransportError> {
        self.post_json(HOOKS, hook)
    }

    pub fn update_payment_hook(
        &self,
        id: Uuid,
        change: HookChange,
    ) -> Result<PaymentHook, TransportError> {
        let input = match change {
            HookChange::Enable(enabled) => serde_json::json!({ "enabled": enabled }),
            HookChange::RotateSecret => serde_json::json!({ "rotateSecret": true }),
        };
        same_hook(self.patch_json(&format!("{HOOKS}/{id}"), &input)?, id)
    }

    pub fn delete_payment_hook(&self, id: Uuid) -> Result<(), TransportError> {
        let _: serde_json::Value = self.delete_json(&format!("{HOOKS}/{id}"))?;
        Ok(())
    }

    pub fn test_payment_hook(&self, id: Uuid) -> Result<HookTest, TransportError> {
        self.post_json(&format!("{HOOKS}/{id}/test"), &serde_json::json!({}))
    }

    pub fn retry_payment_hook(
        &self,
        id: Uuid,
        delivery: Uuid,
    ) -> Result<PaymentHook, TransportError> {
        let path = format!("{HOOKS}/{id}/deliveries/{delivery}/retry");
        same_hook(self.post_json(&path, &serde_json::json!({}))?, id)
    }
}
