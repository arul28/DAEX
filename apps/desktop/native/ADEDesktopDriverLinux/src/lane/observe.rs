//! A lane's element map: the AT-SPI walk, the observation, handles and text.

use super::{hex, random_bytes, Lane, TILE_SIZE};
use crate::atspi::{Element, Walk};
use crate::draw::{write_png, Canvas, PALETTE};
use crate::fail;
use crate::protocol::{code, iso_now, now_ms, DResult, DriverError, Req};
use crate::xconn::{FrameSource, WinInfo};
use serde_json::{json, Value};
use std::hash::Hasher;
use std::path::Path;
use std::time::{Duration, Instant};

const OBSERVATION_RETENTION: usize = 8;
const WALK_BUDGET: Duration = Duration::from_millis(2500);
const WALK_NODE_CAP: usize = 12_000;

/// A 64-bit hash of a frame's pixels: equal frames reuse the last PNG.
fn frame_hash(rgb: &[u8]) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    hasher.write(rgb);
    hasher.finish()
}

/// Puts the last frame's PNG at `shot` (a copy, unless it is the same file).
fn reuse_png(prev: &Path, shot: &Path) -> bool {
    if prev == shot {
        return prev.is_file();
    }
    std::fs::copy(prev, shot).is_ok()
}

impl Lane {
    /// The display as a PNG at `shot`. A screen that has not drawn since the
    /// last frame (no XDamage) or drew the same pixels (equal hash) copies the
    /// last PNG instead of reading and encoding a new one. `keep_rgb` (the map
    /// draws on the pixels) always reads the frame. Answers the pixels when
    /// kept, and how the frame was made.
    fn write_screenshot(&self, shot: &Path, keep_rgb: bool) -> DResult<(Option<(u32, u32, Vec<u8>)>, FrameSource)> {
        let mut last = self.last_frame.lock().unwrap();
        let mut x = self.x.lock().unwrap();
        let dirty = x.take_damage();
        if !dirty && !keep_rgb {
            if let Some((_, prev)) = last.as_mut() {
                if reuse_png(prev, shot) {
                    *prev = shot.to_path_buf();
                    return Ok((None, FrameSource::Unchanged));
                }
            }
        }
        // Forget the last frame first: the damage is already cleared, so a
        // capture or write that fails below must not leave it to stand in for
        // a screen that has since drawn.
        let prev = last.take();
        let (w, h, rgb, source) = x.capture_rgb()?;
        drop(x);
        let hash = frame_hash(&rgb);
        if let Some((prev_hash, prev)) = prev {
            if prev_hash == hash && reuse_png(&prev, shot) {
                *last = Some((hash, shot.to_path_buf()));
                return Ok((keep_rgb.then_some((w, h, rgb)), FrameSource::SamePixels));
            }
        }
        write_png(shot, w, h, &rgb)?;
        *last = Some((hash, shot.to_path_buf()));
        Ok((keep_rgb.then_some((w, h, rgb)), source))
    }

    pub(crate) fn walk(&self, budget: Duration) -> Walk {
        match self.a11y.as_ref() {
            Some(a11y) => a11y.walk(budget, WALK_NODE_CAP).unwrap_or_else(|e| Walk {
                elements: Vec::new(),
                truncated_reason: Some("stalled"),
                stalled_apps: vec![e.message],
            }),
            None => Walk {
                elements: Vec::new(),
                truncated_reason: Some("stalled"),
                stalled_apps: vec![format!(
                    "Accessibility is unavailable on this lane screen ({}); act by coordinates from the screenshot.",
                    self.a11y_error.clone().unwrap_or_else(|| "no accessibility bus".into())
                )],
            },
        }
    }

    fn element_window(windows: &[WinInfo], e: &Element) -> Option<u32> {
        let (cx, cy) = (e.x + e.width / 2, e.y + e.height / 2);
        windows
            .iter()
            .find(|w| w.contains(cx, cy) && (e.pid == 0 || w.pid == 0 || w.pid == e.pid))
            .or_else(|| windows.iter().find(|w| w.contains(cx, cy)))
            .map(|w| w.id)
    }

    fn element_json(index: usize, obs: &str, e: &Element, windows: &[WinInfo], parent: Option<usize>) -> Value {
        json!({
            "index": index,
            "handle": format!("obs-{obs}:e:{index}"),
            "role": e.role,
            "subrole": Value::Null,
            "title": if e.name.is_empty() { Value::Null } else { json!(e.name) },
            "label": Value::Null,
            "value": e.value,
            "identifier": Value::Null,
            "help": Value::Null,
            "enabled": e.enabled,
            "focused": e.focused,
            "actions": e.actions,
            "frame": {"x": e.x, "y": e.y, "width": e.width, "height": e.height},
            "center": {"x": e.x + e.width / 2, "y": e.y + e.height / 2},
            "windowId": Self::element_window(windows, e),
            "pid": e.pid,
            "parentIndex": parent,
        })
    }

    pub fn observe(&self, req: &Value) -> DResult<Value> {
        let started = Instant::now();
        let limit = req.i64_field("limit").unwrap_or(200).clamp(1, 2000) as usize;
        let window_filter = req.i64_field("windowId").map(|w| w as u32);
        let windows = self.windows();
        let target_window: Option<WinInfo> = if let Some(wid) = window_filter {
            match windows.iter().find(|w| w.id == wid).cloned() {
                Some(win) => Some(win),
                None => fail!(code::WINDOW_NOT_FOUND, "Window {wid} is not on this lane's screen."),
            }
        } else {
            None
        };
        let walk_started = Instant::now();
        let walk = self.walk(WALK_BUDGET);
        let walk_ms = walk_started.elapsed().as_millis() as u64;
        let mut all: Vec<Element> = walk.elements;
        if let Some(wid) = window_filter {
            all.retain(|e| Self::element_window(&windows, e) == Some(wid));
        }
        // Keep only elements on the screen; trim to the limit with the ones
        // an agent acts on first, in tree order.
        all.retain(|e| e.x + e.width > 0 && e.y + e.height > 0 && e.x < self.width as i32 && e.y < self.height as i32);
        let element_count = all.len();
        let mut keep: Vec<bool> = vec![false; all.len()];
        let mut kept = 0;
        for pass in [true, false] {
            for (i, e) in all.iter().enumerate() {
                if kept >= limit {
                    break;
                }
                if !keep[i] && e.interactive == pass {
                    keep[i] = true;
                    kept += 1;
                }
            }
        }
        let mut remap: Vec<Option<usize>> = vec![None; all.len()];
        let mut elements: Vec<Element> = Vec::new();
        for (i, e) in all.into_iter().enumerate() {
            if keep[i] {
                remap[i] = Some(elements.len());
                let mut e = e;
                e.parent = e.parent.and_then(|p| remap.get(p).copied().flatten());
                elements.push(e);
            }
        }
        let obs_id = hex(&random_bytes(5));
        let elements_json: Vec<Value> =
            elements.iter().enumerate().map(|(i, e)| Self::element_json(i, &obs_id, e, &windows, e.parent)).collect();
        let screenshot_path = req.str_field("screenshotPath");
        let map_path = if req.bool_field("map") {
            Some(req.str_field("mapPath").unwrap_or_else(|| {
                screenshot_path.clone().map(|p| p.replace(".png", ".map.png")).unwrap_or_else(|| self.dir.join("map.png").display().to_string())
            }))
        } else {
            None
        };
        let capture_started = Instant::now();
        let mut frame_source: Option<&'static str> = None;
        let mut captured_dims: Option<(u32, u32)> = None;
        // Exact clipped on-screen rectangle of the captured window, so a
        // partially off-screen window reports the crop's real desktop origin
        // and size at 1:1 scale instead of dividing clipped width by full width.
        let mut clipped_window_bounds: Option<(i32, i32, u32, u32)> = target_window.as_ref().map(|win| {
            let x0 = win.x.clamp(0, self.width as i32);
            let y0 = win.y.clamp(0, self.height as i32);
            let x1 = (win.x + win.width).clamp(0, self.width as i32);
            let y1 = (win.y + win.height).clamp(0, self.height as i32);
            (x0, y0, (x1 - x0).max(1) as u32, (y1 - y0).max(1) as u32)
        });
        let shot = if req.bool_field("skipScreenshot") && map_path.is_none() {
            None
        } else {
            let shot = screenshot_path.clone().unwrap_or_else(|| self.dir.join(format!("observe-{obs_id}.png")).display().to_string());
            if let Some(win) = target_window.as_ref() {
                let (fw, fh, full_rgb, source) = self.x.lock().unwrap().capture_rgb()?;
                frame_source = Some(source.as_str());
                let crop_x0 = win.x.clamp(0, fw as i32);
                let crop_y0 = win.y.clamp(0, fh as i32);
                let (cw, ch, mut cropped) = super::windows::crop_rgb(&full_rgb, fw, fh, win.x, win.y, win.width, win.height);
                write_png(Path::new(&shot), cw, ch, &cropped)?;
                captured_dims = Some((cw, ch));
                clipped_window_bounds = Some((crop_x0, crop_y0, cw, ch));
                if let Some(mp) = map_path.as_ref() {
                    let mut canvas = Canvas { w: cw as i32, h: ch as i32, rgb: &mut cropped };
                    for (i, e) in elements.iter().enumerate() {
                        let c = PALETTE[i % PALETTE.len()];
                        let lx = e.x - crop_x0;
                        let ly = e.y - crop_y0;
                        canvas.rect(lx, ly, e.width, e.height, c);
                        canvas.label(lx.max(0), (ly - 14).max(0), i, c);
                    }
                    write_png(Path::new(mp), cw, ch, &cropped)?;
                }
            } else {
                let (pixels, source) = self.write_screenshot(Path::new(&shot), map_path.is_some())?;
                frame_source = Some(source.as_str());
                if let Some((w, h, _)) = pixels.as_ref() {
                    captured_dims = Some((*w, *h));
                } else {
                    captured_dims = Some((self.width, self.height));
                }
                if let (Some(mp), Some((w, h, mut rgb))) = (map_path.as_ref(), pixels) {
                    let mut canvas = Canvas { w: w as i32, h: h as i32, rgb: &mut rgb };
                    for (i, e) in elements.iter().enumerate() {
                        let c = PALETTE[i % PALETTE.len()];
                        canvas.rect(e.x, e.y, e.width, e.height, c);
                        canvas.label(e.x, (e.y - 14).max(0), i, c);
                    }
                    write_png(Path::new(mp), w, h, &rgb)?;
                }
            }
            Some(shot)
        };
        {
            let mut obs = self.observations.lock().unwrap();
            obs.push_back((obs_id.clone(), elements));
            while obs.len() > OBSERVATION_RETENTION {
                obs.pop_front();
            }
        }
        let truncated = walk.truncated_reason.is_some() || element_count > kept;
        let reason = walk.truncated_reason.or(if element_count > kept { Some("limit") } else { None });
        let (logical_w, logical_h) = match clipped_window_bounds {
            Some((_, _, cw, ch)) => (cw, ch),
            None => (self.width, self.height),
        };
        let (image_w, image_h) = captured_dims.unwrap_or((logical_w, logical_h));
        let screenshot_scale = if logical_w > 0 { image_w as f64 / logical_w as f64 } else { 1.0 };
        let listed_windows: Vec<Value> = match target_window.as_ref() {
            Some(win) => vec![self.window_json(win)],
            None => windows.iter().map(|w| self.window_json(w)).collect(),
        };
        self.touch();
        let mut out = json!({
            "id": obs_id,
            "laneId": self.lane_id,
            "capturedAt": iso_now(),
            "screenshotPath": shot,
            "mapPath": map_path,
            "imageWidth": image_w,
            "imageHeight": image_h,
            "screenshotScale": screenshot_scale,
            "display": {
                "width": image_w,
                "height": image_h,
                "imageWidth": image_w,
                "imageHeight": image_h,
                "scale": 1,
                "screenshotScale": screenshot_scale,
                "origin": {"x": 0, "y": 0},
                "bounds": {"x": 0, "y": 0, "width": self.width, "height": self.height},
            },
            "windows": listed_windows,
            "elements": elements_json,
            "elementCount": element_count,
            "truncated": truncated,
            "truncatedReason": reason,
            "stalledApps": walk.stalled_apps,
            "caption": req.str_field("caption"),
            "platform": "linux",
            // Durations and the frame path only: no screen content.
            "timings": {
                "walkMs": walk_ms,
                "captureMs": if frame_source.is_some() { json!(capture_started.elapsed().as_millis() as u64) } else { Value::Null },
                "totalMs": started.elapsed().as_millis() as u64,
                "frame": frame_source,
            },
        });
        if let Some((bx, by, bw, bh)) = clipped_window_bounds {
            if let Some(map) = out.as_object_mut() {
                map.insert(
                    "windowBounds".into(),
                    json!({"x": bx, "y": by, "width": bw, "height": bh}),
                );
            }
        }
        Ok(out)
    }

    /// One frame-ring sample using XDamage + MIT-SHM/GetImage 64x64 FNV-1a tile
    /// hashing (L-05). Does not `touch()` the lane so idle sweeps stay accurate.
    pub fn frame_sample(&self, req: &Value) -> DResult<Value> {
        let started = Instant::now();
        let full = req.bool_field("full");
        let mut tiles = self.frame_tiles.lock().unwrap();
        let mut x = self.x.lock().unwrap();
        let dirty = x.take_sample_damage();
        let warmed = !tiles.hashes.is_empty();
        if !dirty && warmed {
            // XDamage round-trip (`get_input_focus` + `poll_for_event`) actively
            // verified zero redraws on Xvfb right now, so `now_ms()` is the true
            // verification timestamp while `frameSeq` stays at the last capture.
            let mut result = json!({
                "laneId": self.lane_id,
                "capturedAtMs": now_ms(),
                "frameSeq": tiles.frame_seq,
                "width": tiles.width,
                "height": tiles.height,
                "tileSize": TILE_SIZE,
                "cols": tiles.cols,
                "rows": tiles.rows,
                "changed": full,
                "changedTiles": 0,
                "source": "xdamage",
                "costMs": started.elapsed().as_millis() as u64,
            });
            if full {
                result["tiles"] = json!(tiles.base64());
            }
            return Ok(result);
        }
        let (w, h, bgrx, _source) = x.capture_bgrx_frame()?;
        drop(x);
        let captured_at_ms = now_ms();
        let (changed_tiles, dirty_rects) = tiles.update_bgrx(w, h, &bgrx);
        tiles.last_captured_at_ms = captured_at_ms;
        tiles.frame_seq = tiles.frame_seq.saturating_add(1);
        let changed = changed_tiles > 0 || (full && !tiles.hashes.is_empty());
        let mut result = json!({
            "laneId": self.lane_id,
            "capturedAtMs": captured_at_ms,
            "frameSeq": tiles.frame_seq,
            "width": tiles.width,
            "height": tiles.height,
            "tileSize": TILE_SIZE,
            "cols": tiles.cols,
            "rows": tiles.rows,
            "changed": changed,
            "changedTiles": changed_tiles,
            "source": "xdamage",
            "costMs": started.elapsed().as_millis() as u64,
        });
        if changed {
            result["tiles"] = json!(tiles.base64());
            if changed_tiles > 0 && !dirty_rects.is_empty() {
                result["dirtyRects"] = json!(dirty_rects
                    .into_iter()
                    .map(|(rx, ry, rw, rh)| json!({"x": rx, "y": ry, "width": rw, "height": rh}))
                    .collect::<Vec<_>>());
            }
        }
        Ok(result)
    }

    pub(crate) fn resolve_handle(&self, handle: &str) -> DResult<(usize, Element)> {
        let rest = handle.strip_prefix("obs-").ok_or_else(|| DriverError::new(code::HANDLE_EXPIRED, "Not an element handle. Observe first."))?;
        let (obs_id, index) = rest
            .split_once(":e:")
            .ok_or_else(|| DriverError::new(code::HANDLE_EXPIRED, "Not an element handle. Observe first."))?;
        let index: usize = index.parse().map_err(|_| DriverError::new(code::HANDLE_EXPIRED, "Not an element handle."))?;
        let obs = self.observations.lock().unwrap();
        let Some((_, elements)) = obs.iter().find(|(id, _)| id == obs_id) else {
            fail!(code::HANDLE_EXPIRED, "That observation is too old. Observe again.");
        };
        let e = elements.get(index).cloned().ok_or_else(|| DriverError::new(code::HANDLE_EXPIRED, "No such element. Observe again."))?;
        Ok((index, e))
    }

    pub(crate) fn matches(e: &Element, needle: &str) -> bool {
        let n = needle.to_lowercase();
        e.name.to_lowercase().contains(&n) || e.value.as_ref().map(|v| v.to_lowercase().contains(&n)).unwrap_or(false)
    }

    /// The element a text names: interactive first, then an exact name, then
    /// the smallest (the order the Windows and macOS drivers use): a label
    /// "Open" must not win a click over the button "Open…".
    pub(crate) fn resolve_text(&self, text: &str) -> DResult<(Option<usize>, Element)> {
        let lower = text.to_lowercase();
        // The newest observation first: the index answered belongs to the
        // tree the service resolves against.
        if let Some((_, elements)) = self.observations.lock().unwrap().back() {
            let pick = elements
                .iter()
                .enumerate()
                .filter(|(_, e)| Self::matches(e, text))
                .min_by_key(|(_, e)| (!e.interactive, e.name.to_lowercase() != lower, e.width * e.height));
            if let Some((i, e)) = pick {
                return Ok((Some(i), e.clone()));
            }
        }
        let walk = self.walk(WALK_BUDGET);
        let pick = walk
            .elements
            .iter()
            .enumerate()
            .filter(|(_, e)| Self::matches(e, text))
            .min_by_key(|(_, e)| (!e.interactive, e.name.to_lowercase() != lower, e.width * e.height));
        match pick {
            Some((_, e)) => Ok((None, e.clone())),
            None => fail!(code::INVALID_ARGUMENT, "Nothing on this lane's screen matches \"{text}\". Observe to see what is there."),
        }
    }
}
