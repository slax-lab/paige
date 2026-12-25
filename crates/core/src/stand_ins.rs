use std::path::PathBuf;

/// Replacements for the outside world. Only `paige-dev` and tests set them.
#[derive(Clone, Debug, Default)]
pub struct StandIns {
    /// The only directory to search for `claude` and `codex`.
    pub programs: Option<PathBuf>,
    /// The address of the Anthropic API.
    pub anthropic: Option<String>,
    /// The devices on this computer find each other through this directory. They then use no public service.
    pub network: Option<PathBuf>,
}
