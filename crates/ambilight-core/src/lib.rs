//! Shared building blocks of the Home Cinema Ambilight apps: LED controller protocols
//! (Bluetooth and network), the color analysis that derives LED colors from a picture, and the
//! room layout that decides which part of the picture each light shows.

pub mod color_analysis;
pub mod controller;
pub mod layout;
pub mod light;
pub mod network;
pub mod protocol;
pub mod scanner;

/// Error type of this crate; `Send + Sync` so it can cross tasks and threads.
pub type Error = Box<dyn std::error::Error + Send + Sync>;
