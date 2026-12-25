//! Request and response types that the account server and the app share.

use serde::{Deserialize, Serialize};

/// The number of free questions of one account.
pub const TRIAL_QUESTIONS: u32 = 20;
/// The largest text of one trial question, in bytes. It contains the context from the book.
pub const MAX_PROMPT_BYTES: usize = 64 * 1024;
/// The server answers a request for the state after this time at the latest.
pub const STATE_WAIT_SECONDS: u64 = 25;

/// Every error code of the account server. The app ignores other codes.
pub const CODES: &[&str] = &[
    "accountDeleted",
    "badDevice",
    "badEmail",
    "badRequest",
    "codeExpired",
    "mailFailed",
    "noTrial",
    "notApproved",
    "notFound",
    "notYet",
    "signedOut",
    "storage",
    "tooLarge",
    "tooMany",
    "tooManyDevices",
    "tooSoon",
    "trialFailed",
    "wrongCode",
];

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Failure {
    pub code: String,
    pub message: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CodeRequest {
    pub email: String,
    /// The public key of the device. The code works only for a sign-in with this key.
    pub key: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Challenge {
    pub challenge: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignInRequest {
    pub email: String,
    pub code: String,
    /// The name for the device list.
    pub name: String,
    pub computer: bool,
    /// The public key of the device.
    pub key: String,
    pub challenge: String,
    /// The signature of `proof` with the secret key of the device.
    pub signature: String,
}

/// The bytes that a device signs to show that it owns its key.
pub fn proof(challenge: &str, email: &str) -> Vec<u8> {
    format!("paige sign-in v1\n{challenge}\n{email}").into_bytes()
}

/// The same address for the app and the server, so both build the same proof.
pub fn normal_email(email: &str) -> String {
    email.trim().to_lowercase()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignInReply {
    pub token: String,
    pub state: AccountInfo,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountInfo {
    pub account_id: String,
    pub email: String,
    pub device_id: String,
    pub approved: bool,
    pub trial_left: u32,
    /// Changes when the device list, an approval or the quota changes.
    pub version: u64,
    /// The time of the server in Unix milliseconds. The device checks its own clock with it.
    pub now: u64,
    /// A pending device gets only itself and the names of the approved computers.
    pub devices: Vec<DeviceInfo>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub id: String,
    pub name: String,
    pub computer: bool,
    pub approved: bool,
    /// The public key. Empty in the list of a pending device.
    pub key: String,
    /// The time since the last contact. It does not depend on the clock of the device.
    pub seen_ago_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DeleteRequest {
    pub code: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TrialRequest {
    pub system: String,
    pub user: String,
}

/// One line of the trial answer. The answer is complete only after `Done`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum TrialLine {
    Text { text: String },
    Done { name: String, trial_left: u32 },
    Failed { code: String, trial_left: u32 },
}
