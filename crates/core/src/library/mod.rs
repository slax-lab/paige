mod import;

use serde_json::Value;

use crate::app::{reply, unknown};
use crate::book::Progress;
use crate::{App, Result};

pub use import::{Book, BookRecord, book, describe, file, import};

pub async fn call(app: &App, action: &str, _args: Value) -> Result<Value> {
    match action {
        "list" => {
            let store = app.store()?;
            let books: Vec<(String, BookRecord)> = store.list("book")?;
            let books = books.into_iter().map(|(id, record)| {
                let progress: Option<Progress> = store.get("progress", &id)?;
                describe(app, &id, record, progress)
            });
            reply(books.collect::<Result<Vec<Book>>>()?)
        }
        _ => Err(unknown(action)),
    }
}
