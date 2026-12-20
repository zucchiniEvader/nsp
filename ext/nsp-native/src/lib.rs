//! Native Rust extension (`nsp-native`) bridging `pi --mode rpc`, OS workspace utilities,
//! Pi's local session store, Pi's package manager, Pi's official MCP configuration, NSP's
//! persistent cross-session Memory + Dreaming runtime, and the Single Always-On Bot + Timers engine.

mod alerts;
mod artifacts;
mod bot;
mod client;
mod files;
mod mcp;
mod memory;
mod packages;
mod protocol;
mod providers;
mod runtime;
mod sessions;
mod skills;
mod sync_server;
mod workspace;

use nsh_core::prelude::*;

pub use alerts::{Alerts, AlertsConfigRecord};
pub use artifacts::{
    ArtifactDetail, ArtifactSummary, ArtifactVersionInfo, Artifacts, PublishArtifactInput,
};
pub use bot::{
    Bot, BotRunRecord, BotRunResult, BotSnapshot, SessionDispatchRecord, TimelineEntry,
    TimelineEntryInput, TimerInput, TimerRecord,
};
pub use client::{PiClient, PiProcessStatus};
pub use files::{
    FileDiffDetail, FilePreview, FileTreeEntry, GitChangeEntry, WorkspaceChangesSnapshot,
    WorkspaceFiles,
};
pub use mcp::{Mcp, McpActionResult, McpProbeEntry, McpProbeResult, McpServerInput, McpServerRecord};
pub use memory::{
    DreamRecord, DreamRunResult, InstructionFileInfo, Memory, MemoryNoteDetail, MemoryNoteSummary,
    MemoryOverview, MemoryScopeSnapshot, ProjectMemoryStat,
};
pub use packages::{InstalledPackage, PackageActionResult, Packages};
pub use providers::{
    CustomProviderInput, ProviderActionResult, ProviderOverview, ProviderRecord, Providers,
    SaveProviderInput,
};
pub use runtime::{
    PiCoreSettings, PiCoreSettingsInput, PiRuntimeStatus, PiVersionCheckResult, Runtime,
    RuntimeActionResult,
};
pub use sessions::{ProjectGroup, SessionSummary, Sessions};
pub use skills::{
    BuiltinSkillInfo, CustomSkillMount, SkillActionResult, SkillDetail, SkillLocations,
    SkillRecord, Skills, SkillsSnapshot,
};
pub use sync_server::{
    Sync, SyncClientInfo, SyncConfigRecord, SyncGateway, SyncNetworkInfo, SyncRequestEnvelope,
    SyncServerStatus,
};
pub use workspace::{DirectoryInfo, PiBinaryInfo, ReadImageResult, Workspace};

/// Exports native modules and classes to TSX (`import { ... } from "nsp-native"`).
#[native_module("nsp-native")]
fn native(registry: &mut Registry) {
    registry
        .module::<Alerts>()
        .module::<Workspace>()
        .module::<WorkspaceFiles>()
        .module::<Runtime>()
        .module::<Providers>()
        .module::<Artifacts>()
        .module::<Sessions>()
        .module::<Packages>()
        .module::<Mcp>()
        .module::<Memory>()
        .module::<Bot>()
        .module::<Skills>()
        .module::<Sync>()
        .class::<PiClient>()
        .class::<SyncGateway>();
}
