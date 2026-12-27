//! The Paige core. It has no interface and no platform code. See docs/spec.md.

mod ai;
mod app;
mod book;
mod devices;
mod dictionary;
mod error;
mod learn;
mod library;
mod lock;
mod log;
mod notes;
mod place;
mod plugins;
mod reading;
mod secrets;
mod sources;
mod stand_ins;
mod store;
mod sync;
mod translation;

pub use app::{App, Config, Event};
pub use devices::{AppState, open_for_test};
pub use error::{Error, Result};
pub use lock::lock_data;
pub use log::Log;
pub use place::Place;
pub use secrets::Secrets;
pub use stand_ins::StandIns;
pub use store::{Record, Store};
