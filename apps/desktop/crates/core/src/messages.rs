//! Client ↔ salon conversations, read and answered from Desktop while online.

use chrono::{DateTime, Utc};
use serde::Deserialize;

pub const LIVE_TOPIC: &str = "messages";

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Author {
    Client,
    Staff,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub author: Author,
    pub staff_name: Option<String>,
    pub body: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagePage {
    pub messages: Vec<Message>,
    pub has_earlier: bool,
    pub unread: u32,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Thread {
    pub client_id: String,
    pub client_name: String,
    pub last_author: Author,
    pub preview: String,
    pub last_at: DateTime<Utc>,
    pub unread: u32,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Threads {
    pub threads: Vec<Thread>,
    pub total: u64,
    pub page: u32,
    pub page_size: u32,
    pub unread_threads: u32,
}

pub fn threads_path(page: u32) -> String {
    format!("/admin/messages?page={}", page.max(1))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_threads_and_pages() {
        let threads: Threads = serde_json::from_value(serde_json::json!({
            "threads": [{
                "clientId": "c", "clientName": "Lucía", "lastAuthor": "client",
                "preview": "Hola", "lastAt": "2026-12-05T10:00:00.000Z", "unread": 2
            }],
            "total": 1, "page": 1, "pageSize": 25, "unreadThreads": 1
        }))
        .unwrap();
        assert_eq!(threads.threads[0].last_author, Author::Client);
        assert_eq!(threads_path(0), "/admin/messages?page=1");
        let page: MessagePage = serde_json::from_value(serde_json::json!({
            "messages": [{
                "id": "m", "author": "staff", "staffName": "Ana", "body": "Sí",
                "createdAt": "2026-12-05T10:05:00.000Z"
            }],
            "hasEarlier": false, "unread": 0
        }))
        .unwrap();
        assert_eq!(page.messages[0].staff_name.as_deref(), Some("Ana"));
    }
}
