//! `ade-desktop-driver now-playing`: what the players on this computer do, as
//! NDJSON.
//!
//! The Linux half of `ade-now-playing.exe`: the same lines out and the same
//! commands in (`native/ADENowPlayingWin/src/main.cpp` has the protocol), read
//! from the desktop's own bus over MPRIS, which Spotify, browsers and VLC speak.
//! It waits for signals and polls nothing, needs no permission, and ends when
//! stdin closes. A cover is a data URL, or the web address the player gave.

use crate::protocol::{log, now_ms, Output};
use futures_util::StreamExt;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::io::BufRead;
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::time::Duration;
use zbus::blocking::Connection;
use zbus::zvariant::{ObjectPath, OwnedValue, Value as Variant};

const PREFIX: &str = "org.mpris.MediaPlayer2.";
const PATH: &str = "/org/mpris/MediaPlayer2";
const ROOT: &str = "org.mpris.MediaPlayer2";
const PLAYER: &str = "org.mpris.MediaPlayer2.Player";
const PROPERTIES: &str = "org.freedesktop.DBus.Properties";
const BUS: &str = "org.freedesktop.DBus";

/// A position this close to where the last one runs to is the same clock.
const SAME_CLOCK_MS: i64 = 1500;
/// How long a burst of changes is gathered before it is read.
const GATHER: Duration = Duration::from_millis(40);
/// A player that hangs is left out, not waited for.
const CALL_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_COVER_BYTES: u64 = 4 * 1024 * 1024;

enum Wake {
    Changed,
    Command(String),
    Quit,
}

/// What was last written for one player.
#[derive(Default)]
struct Sent {
    clock_key: String,
    position_ms: i64,
    updated_at_ms: i64,
    cover_key: Option<String>,
    name: Option<String>,
    named: bool,
}

pub fn run() -> i32 {
    let out = Output::new();
    let conn = match zbus::blocking::connection::Builder::session().and_then(|b| b.method_timeout(CALL_TIMEOUT).build()) {
        Ok(conn) => conn,
        Err(e) => {
            out.write(&json!({"type": "error", "message": format!("No desktop session bus: {e}")}));
            return 1;
        }
    };
    let (tx, rx) = channel::<Wake>();
    if let Err(e) = watch(&conn, tx.clone()) {
        out.write(&json!({"type": "error", "message": format!("The desktop session bus refused: {e}")}));
        return 1;
    }
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            let line = line.trim();
            if line == "quit" {
                break;
            }
            if !line.is_empty() && tx.send(Wake::Command(line.to_string())).is_err() {
                return;
            }
        }
        let _ = tx.send(Wake::Quit);
    });

    let mut sent: HashMap<String, Sent> = HashMap::new();
    let mut last = String::new();
    publish(&conn, &out, &mut sent, &mut last);
    loop {
        let Ok(mut wake) = rx.recv() else { return 0 };
        // Everything that arrives together is answered with one line.
        loop {
            match wake {
                Wake::Quit => return 0,
                Wake::Changed => {}
                Wake::Command(line) => {
                    let ok = command(&conn, &line).unwrap_or_else(|e| {
                        log(&format!("now-playing: {e}"));
                        false
                    });
                    out.write(&json!({"type": "result", "ok": ok}));
                }
            }
            match rx.recv_timeout(GATHER) {
                Ok(next) => wake = next,
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => return 0,
            }
        }
        publish(&conn, &out, &mut sent, &mut last);
    }
}

/// Wakes the main loop when a player comes, goes, changes or jumps.
fn watch(conn: &Connection, tx: Sender<Wake>) -> zbus::Result<()> {
    for rule in [
        format!("type='signal',sender='{BUS}',interface='{BUS}',member='NameOwnerChanged',arg0namespace='{ROOT}'"),
        format!("type='signal',interface='{PROPERTIES}',member='PropertiesChanged',path='{PATH}'"),
        format!("type='signal',interface='{PLAYER}',member='Seeked',path='{PATH}'"),
    ] {
        conn.call_method(Some(BUS), "/org/freedesktop/DBus", Some(BUS), "AddMatch", &(rule,))?;
    }
    let mut messages = zbus::MessageStream::from(conn.inner());
    std::thread::spawn(move || {
        zbus::block_on(async {
            while let Some(message) = messages.next().await {
                let signal = message.is_ok_and(|m| m.header().message_type() == zbus::message::Type::Signal);
                if signal && tx.send(Wake::Changed).is_err() {
                    return;
                }
            }
        });
        // The desktop session ended.
        std::process::exit(0);
    });
    Ok(())
}

/// Every player on the bus, except the app that started this program: it shows its own already.
fn players(conn: &Connection) -> zbus::Result<Vec<String>> {
    let own = std::os::unix::process::parent_id();
    let reply = conn.call_method(Some(BUS), "/org/freedesktop/DBus", Some(BUS), "ListNames", &())?;
    let mut names: Vec<String> = reply.body().deserialize::<Vec<String>>()?;
    names.retain(|name| name.starts_with(PREFIX) && !name.ends_with(".playerctld"));
    names.retain(|name| {
        let pid = conn
            .call_method(Some(BUS), "/org/freedesktop/DBus", Some(BUS), "GetConnectionUnixProcessID", &(name.as_str(),))
            .ok()
            .and_then(|m| m.body().deserialize::<u32>().ok());
        pid != Some(own)
    });
    names.sort();
    Ok(names)
}

fn properties(conn: &Connection, name: &str) -> zbus::Result<HashMap<String, OwnedValue>> {
    conn.call_method(Some(name), PATH, Some(PROPERTIES), "GetAll", &(PLAYER,))?.body().deserialize()
}

fn property(conn: &Connection, name: &str, interface: &str, key: &str) -> Option<OwnedValue> {
    let reply = conn.call_method(Some(name), PATH, Some(PROPERTIES), "Get", &(interface, key)).ok()?;
    reply.body().deserialize::<OwnedValue>().ok()
}

fn text(value: Option<&Variant<'_>>) -> String {
    match value {
        Some(Variant::Str(s)) => s.to_string(),
        Some(Variant::ObjectPath(p)) => p.to_string(),
        Some(Variant::Value(inner)) => text(Some(inner)),
        // Artists come as a list.
        Some(Variant::Array(items)) => items.iter().map(|v| text(Some(v))).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(", "),
        _ => String::new(),
    }
}

/// Players write lengths and positions with whatever number type they like.
fn number(value: Option<&Variant<'_>>) -> i64 {
    match value {
        Some(Variant::I64(n)) => *n,
        Some(Variant::U64(n)) => i64::try_from(*n).unwrap_or(0),
        Some(Variant::I32(n)) => i64::from(*n),
        Some(Variant::U32(n)) => i64::from(*n),
        Some(Variant::F64(n)) => *n as i64,
        Some(Variant::Value(inner)) => number(Some(inner)),
        _ => 0,
    }
}

fn flag(value: Option<&OwnedValue>) -> Option<bool> {
    match value.map(|v| &**v) {
        Some(Variant::Bool(b)) => Some(*b),
        _ => None,
    }
}

fn metadata(props: &HashMap<String, OwnedValue>) -> HashMap<String, Variant<'_>> {
    let Some(Variant::Dict(dict)) = props.get("Metadata").map(|v| &**v) else { return HashMap::new() };
    dict.iter()
        .filter_map(|(key, value)| match key {
            Variant::Str(key) => Some((key.to_string(), value.try_clone().ok()?)),
            _ => None,
        })
        .collect()
}

fn publish(conn: &Connection, out: &Output, sent: &mut HashMap<String, Sent>, last: &mut String) {
    let names = match players(conn) {
        Ok(names) => names,
        Err(e) => {
            log(&format!("now-playing: {e}"));
            return;
        }
    };
    let mut sessions: Vec<Map<String, Value>> = Vec::new();
    let mut covers: Vec<(String, String)> = Vec::new();
    let mut signature = String::new();
    let mut read = HashSet::new();
    for name in &names {
        let Ok(props) = properties(conn, name) else { continue };
        let id = name[PREFIX.len()..].to_string();
        let meta = metadata(&props);
        let entry = sent.entry(id.clone()).or_default();
        if !entry.named {
            entry.name = property(conn, name, ROOT, "Identity").map(|v| text(Some(&v))).filter(|s| !s.is_empty());
            entry.named = true;
        }
        let title = text(meta.get("xesam:title"));
        let artist = text(meta.get("xesam:artist"));
        let album = text(meta.get("xesam:album"));
        let status = match text(props.get("PlaybackStatus").map(|v| &**v)).as_str() {
            "Playing" => "playing",
            "Paused" => "paused",
            _ => "stopped",
        };
        let duration_ms = number(meta.get("mpris:length")) / 1000;
        // Position is the one property that changes without a signal: `GetAll` reads it now.
        let mut position_ms = number(props.get("Position").map(|v| &**v)) / 1000;
        let mut updated_at_ms = now_ms() as i64;
        let clock_key = format!("{title}\u{1f}{artist}\u{1f}{album}\u{1f}{status}\u{1f}{duration_ms}");
        let expected = entry.position_ms + if status == "playing" { updated_at_ms - entry.updated_at_ms } else { 0 };
        if clock_key == entry.clock_key && (expected - position_ms).abs() < SAME_CLOCK_MS {
            position_ms = entry.position_ms;
            updated_at_ms = entry.updated_at_ms;
        }
        entry.clock_key = clock_key;
        entry.position_ms = position_ms;
        entry.updated_at_ms = updated_at_ms;
        let can = |key: &str| flag(props.get(key)).unwrap_or(true);
        let shuffle = flag(props.get("Shuffle"));
        let repeat = match text(props.get("LoopStatus").map(|v| &**v)).as_str() {
            "Track" => Some("track"),
            "Playlist" => Some("list"),
            "None" => Some("none"),
            _ => None,
        };
        let line = json!({
            "id": id, "app": id, "name": entry.name,
            "title": title, "artist": artist, "album": album, "status": status,
            "positionMs": position_ms, "durationMs": duration_ms, "updatedAtMs": updated_at_ms,
            "canPlay": can("CanPlay"), "canPause": can("CanPause"),
            "canNext": can("CanGoNext"), "canPrevious": can("CanGoPrevious"), "canSeek": can("CanSeek"),
            "canShuffle": shuffle.is_some(), "canRepeat": repeat.is_some(),
            "shuffle": shuffle, "repeat": repeat,
        });
        let cover = text(meta.get("mpris:artUrl"));
        signature.push_str(&line.to_string());
        signature.push_str(&cover);
        let Value::Object(line) = line else { continue };
        sessions.push(line);
        covers.push((id.clone(), cover));
        read.insert(id);
    }
    sent.retain(|id, _| read.contains(id));
    // No player is an answer too: it is said once, not at every signal.
    if signature.is_empty() {
        signature.push_str("none");
    }
    if signature == *last {
        return;
    }
    *last = signature;
    for (line, (id, cover)) in sessions.iter_mut().zip(covers) {
        let Some(entry) = sent.get_mut(&id) else { continue };
        if entry.cover_key.as_deref() != Some(cover.as_str()) {
            line.insert("artwork".into(), cover_picture(&cover).map_or(Value::Null, Value::String));
            entry.cover_key = Some(cover);
        }
    }
    out.write(&json!({"type": "sessions", "current": Value::Null, "sessions": sessions}));
}

/// A web address as it is; a file some players write, as a data URL.
fn cover_picture(url: &str) -> Option<String> {
    if url.starts_with("https://") || url.starts_with("data:image/") {
        return Some(url.to_string());
    }
    let path = percent_decoded(url.strip_prefix("file://")?);
    let info = std::fs::metadata(&path).ok()?;
    if !info.is_file() || info.len() == 0 || info.len() > MAX_COVER_BYTES {
        return None;
    }
    let bytes = std::fs::read(&path).ok()?;
    let kind = match bytes.as_slice() {
        [0x89, b'P', b'N', b'G', ..] => "png",
        [0xff, 0xd8, 0xff, ..] => "jpeg",
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => "webp",
        _ => return None,
    };
    Some(format!("data:image/{kind};base64,{}", base64(&bytes)))
}

fn percent_decoded(text: &str) -> std::path::PathBuf {
    use std::os::unix::ffi::OsStringExt;
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = (bytes[i] == b'%').then(|| text.get(i + 1..i + 3)).flatten().and_then(|h| u8::from_str_radix(h, 16).ok());
        out.push(hex.unwrap_or(bytes[i]));
        i += if hex.is_some() { 3 } else { 1 };
    }
    std::ffi::OsString::from_vec(out).into()
}

fn base64(bytes: &[u8]) -> String {
    const SET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = u32::from(chunk[0]) << 16 | u32::from(*chunk.get(1).unwrap_or(&0)) << 8 | u32::from(*chunk.get(2).unwrap_or(&0));
        for i in 0..4 {
            out.push(if i <= chunk.len() { SET[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
        }
    }
    out
}

/// `<command> [<id>]`, as on Windows. Without an id: the one player there is.
fn command(conn: &Connection, line: &str) -> zbus::Result<bool> {
    let (command, id) = line.split_once(' ').unwrap_or((line, ""));
    let names = players(conn)?;
    let Some(name) = names.iter().find(|name| if id.is_empty() { names.len() == 1 } else { &name[PREFIX.len()..] == id }) else {
        return Ok(false);
    };
    let (verb, value) = command.split_once(':').unwrap_or((command, ""));
    let call = |method: &str| conn.call_method(Some(name.as_str()), PATH, Some(PLAYER), method, &()).map(|_| true);
    let set = |key: &str, value: Variant<'_>| conn.call_method(Some(name.as_str()), PATH, Some(PROPERTIES), "Set", &(PLAYER, key, value)).map(|_| true);
    match verb {
        "play" => call("Play"),
        "pause" => call("Pause"),
        "toggle" => call("PlayPause"),
        "next" => call("Next"),
        "previous" => call("Previous"),
        "shuffle" => set("Shuffle", Variant::from(value == "on")),
        "repeat" => set("LoopStatus", Variant::from(match value {
            "track" => "Track",
            "list" => "Playlist",
            _ => "None",
        })),
        "seek" => {
            let to = value.parse::<i64>().unwrap_or(0).max(0) * 1000;
            let props = properties(conn, name)?;
            let track = text(metadata(&props).get("mpris:trackid"));
            match ObjectPath::try_from(track.as_str()) {
                Ok(track) => conn.call_method(Some(name.as_str()), PATH, Some(PLAYER), "SetPosition", &(track, to))?,
                // Without a track id there is only "this much further".
                Err(_) => {
                    let by = to - number(props.get("Position").map(|v| &**v));
                    conn.call_method(Some(name.as_str()), PATH, Some(PLAYER), "Seek", &(by,))?
                }
            };
            Ok(true)
        }
        _ => Ok(false),
    }
}
