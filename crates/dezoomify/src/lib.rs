//! Parsers consume supplied bytes; [`Host`] supplies platform I/O and resources.
//! Use [`dezoomify()`] for one selected image or [`Job`] to retain a catalog and
//! schedule its entries. Staged callers own host settlement; see [`Job`].
#![forbid(unsafe_code)]
#![deny(clippy::too_many_lines)]
#![cfg_attr(not(test), deny(clippy::disallowed_methods, clippy::disallowed_types))]
#![cfg_attr(test, allow(clippy::disallowed_methods, clippy::disallowed_types))]

#[cfg(test)]
extern crate self as dezoomify;

pub mod arcgis;
pub mod bulk_text;
pub mod core;
pub mod custom_yaml;
pub mod dzi;
pub mod fsi;
pub mod fzp;
pub mod generic;
pub mod google_arts_and_culture;
pub mod hungaricana;
pub mod iiif;
pub mod iipimage;
pub mod krpano;
pub mod lizardtech;
pub mod pnav;
pub mod second_canvas;
pub mod topviewer;
pub mod vec2d;
pub mod viewer;
pub mod vls;
pub mod wmts;
pub mod xlimage;
pub mod zif;
pub mod zoomify;

pub mod model;

mod acquisition;
pub mod host;
mod pacing;
pub mod retry;
mod run;
pub use host::Host;
pub use run::{Job, dezoomify};

mod javascript;
mod json_utils;
mod markup;
mod template;
#[cfg(test)]
mod test_support;
mod web_page;

pub use vec2d::Vec2d;
