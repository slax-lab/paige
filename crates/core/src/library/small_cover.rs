//! Small covers for the shelf. The cover in a book can need 15 MB of memory on the screen, and a shelf shows many books.

use std::io::Cursor;
use std::path::{Path, PathBuf};

use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::imageops::FilterType;
use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageEncoder, ImageReader, Limits};
use sha2::{Digest, Sha256};
use tokio::sync::Semaphore;

use super::{BookRecord, image_type};
use crate::{App, Error, Result};

/// The path of a small cover is this and the path of the cover.
pub const SMALL_COVER: &str = "paige-small/";

/// A small cover fills this frame. A cover on the shelf is at most about 200 pixels wide, on a screen with a scale of 2.
const FRAME: (u32, u32) = (400, 600);
const QUALITY: u8 = 85;
const MAX_SIDE: u32 = 12_000;
const MAX_MEMORY: u64 = 256 * 1024 * 1024;

/// The shelf asks for many covers at once, and each large image needs memory.
static WORKERS: Semaphore = Semaphore::const_new(3);

/// Returns the small version of the cover of a book, and keeps it in the cache. An image that is small already, or that
/// this function cannot read, stays the same.
pub async fn small_cover(app: &App, book_id: &str, cover: &str) -> Result<(String, Vec<u8>)> {
    let record: Option<BookRecord> = app.store()?.get("book", book_id)?;
    if record.is_none_or(|record| record.cover.as_deref() != Some(cover)) {
        return Err(Error::not_found("the cover"));
    }
    let path = directory(app, book_id)?.join(name(cover));
    if let Ok(bytes) = tokio::fs::read(&path).await
        && let Some(kind) = image_type(&bytes)
    {
        return Ok((kind.into(), bytes));
    }
    let _worker = WORKERS.acquire().await;
    let (kind, bytes) = app.full_resource(book_id, cover).await?;
    let (app, book_id) = (app.clone(), book_id.to_string());
    tokio::task::spawn_blocking(move || {
        let Some((small_kind, small)) = shrink(&bytes) else {
            return (kind, bytes);
        };
        // The shelf can show the cover without the cache.
        if let Err(error) = keep(&app, &book_id, &path, &small) {
            app.log().failure("small cover", &error);
        }
        (small_kind.into(), small)
    })
    .await
    .map_err(|_| Error::new("storage", "the small cover stopped"))
}

/// Removes the small covers of a book.
pub fn remove(app: &App, book_id: &str) -> Result<()> {
    match std::fs::remove_dir_all(directory(app, book_id)?) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

pub fn is_book_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn directory(app: &App, book_id: &str) -> Result<PathBuf> {
    // The ID can come from another device, and it becomes a part of a path.
    if !is_book_id(book_id) {
        return Err(Error::new("badRecord", "the book has a wrong ID"));
    }
    Ok(app.library_directory()?.join("cache/covers").join(book_id))
}

fn name(cover: &str) -> String {
    let hash = Sha256::digest(cover);
    hash.iter().take(16).map(|byte| format!("{byte:02x}")).collect()
}

fn keep(app: &App, book_id: &str, path: &Path, bytes: &[u8]) -> Result<()> {
    let _books = app.lock_books();
    // The user can delete the book, or select another cover, in between.
    let record: Option<BookRecord> = app.store()?.get("book", book_id)?;
    let is_current = record.is_some_and(|record| record.cover.is_some_and(|cover| path.ends_with(name(&cover))));
    let Some(directory) = path.parent().filter(|_| is_current) else {
        return Ok(());
    };
    // An earlier cover of the book is not necessary any more.
    let _ = std::fs::remove_dir_all(directory);
    std::fs::create_dir_all(directory)?;
    let part = path.with_extension("part");
    std::fs::write(&part, bytes)?;
    Ok(std::fs::rename(part, path)?)
}

/// Returns the media type and the content of a smaller image, or nothing if there is no use for one.
fn shrink(bytes: &[u8]) -> Option<(&'static str, Vec<u8>)> {
    image_type(bytes)?;
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format().ok()?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    limits.max_alloc = Some(MAX_MEMORY);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().ok()?;
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    // The result has RGB colors, so a profile for gray or CMYK does not fit.
    let profile = decoder.icc_profile().ok().flatten();
    let profile = profile.filter(|profile| profile.get(16..20) == Some(b"RGB "));
    let mut image = DynamicImage::from_decoder(decoder).ok()?;
    image.apply_orientation(orientation);

    let (width, height) = (f64::from(image.width()), f64::from(image.height()));
    let scale = (f64::from(FRAME.0) / width).max(f64::from(FRAME.1) / height);
    if scale >= 1.0 {
        return None;
    }
    let side = |length: f64| (length * scale).round() as u32;
    let small = image.resize_exact(side(width), side(height), FilterType::Triangle);

    let mut output = Vec::new();
    let is_clear = small.color().has_alpha() && small.to_rgba8().pixels().any(|pixel| pixel.0[3] < 255);
    if is_clear {
        let mut encoder = PngEncoder::new(&mut output);
        if let Some(profile) = profile {
            encoder.set_icc_profile(profile).ok()?;
        }
        DynamicImage::from(small.to_rgba8()).write_with_encoder(encoder).ok()?;
        return Some(("image/png", output));
    }
    let mut encoder = JpegEncoder::new_with_quality(&mut output, QUALITY);
    if let Some(profile) = profile {
        encoder.set_icc_profile(profile).ok()?;
    }
    DynamicImage::from(small.to_rgb8()).write_with_encoder(encoder).ok()?;
    Some(("image/jpeg", output))
}
