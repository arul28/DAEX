// ADE's MusicKit control script. The host forwards ADE's JSON commands here
// (chrome.webview message events) and writes what we post back to its stdout.
//
// Wire format, one JSON object per message:
//   command: {"rid":"r1","cmd":"<name>", ...args}
//   reply:   {"reply":"r1","cmd":"<name>","ok":true,"result":...} or {"ok":false,"error":"..."}
//   event:   {"event":"<name>", ...}
//
// Tokens arrive in `configure` and leave in `authorize`'s reply only. Nothing
// here logs them. MusicKit saves the Music-User-Token in this profile's
// localStorage; ADE keeps it in its own encrypted store and passes it in on
// every start, so the page deletes MusicKit's copy whenever MusicKit writes it.
(function () {
  "use strict";
  var post = function (o) {
    try { window.chrome.webview.postMessage(JSON.stringify(o)); } catch (e) { /* host gone */ }
  };
  var statusEl = function (text) {
    var el = document.getElementById("status");
    if (el) el.textContent = text;
  };
  var loaded = false;
  var mk = null;
  var lastTimeEmit = 0;
  // A queue restored paused (play:false) has no song loaded until its first
  // play. Until then `awaitingFirstPlay` is true and `pendingSeek` is the second
  // it continues from: MusicKit drops a seek made before the song has loaded,
  // so that play starts there instead (see `startAt`).
  var awaitingFirstPlay = false;
  var pendingSeek = 0;
  // Where the song a queue was set to start with is. MusicKit's queue.position
  // is -1 or stale until the first play, so this names that song until then.
  var startIndex = 0;
  // Moves with every new queue. A song clicked while another one still loads
  // wins: the older start must not report an error or touch the newer queue.
  var queueGen = 0;

  // MusicKit's key is "<prefix>.<team id>.media-user-token".
  var forgetSavedUserToken = function () {
    try {
      for (var i = localStorage.length - 1; i >= 0; i--) {
        var key = localStorage.key(i);
        if (key && /\.media-user-token$/.test(key)) localStorage.removeItem(key);
      }
    } catch (e) { /* storage unavailable: nothing saved */ }
  };
  // Before MusicKit loads: a token saved by an older build must not sign it in.
  forgetSavedUserToken();

  var stateNames = {};
  var playbackStateName = function (n) {
    if (!stateNames.ready && window.MusicKit && MusicKit.PlaybackStates) {
      for (var k in MusicKit.PlaybackStates) {
        if (typeof MusicKit.PlaybackStates[k] === "number") stateNames[MusicKit.PlaybackStates[k]] = k;
      }
      stateNames.ready = true;
    }
    return stateNames[n] || "none";
  };

  var artworkOf = function (item) {
    var art = item && (item.artwork || (item.attributes && item.attributes.artwork));
    return art && art.url ? { url: art.url, width: art.width || null, height: art.height || null, bgColor: art.bgColor || null } : null;
  };

  // Known for songs that were queued by their own ids.
  var artistIdOf = function (item) {
    var artists = item.relationships && item.relationships.artists;
    var first = artists && artists.data && artists.data[0];
    return first && first.id ? String(first.id) : null;
  };

  var slimItem = function (item) {
    if (!item) return null;
    var a = item.attributes || {};
    var pp = item.playParams || a.playParams || {};
    return {
      id: String(item.id),
      type: item.type || null,
      title: item.title || a.name || "",
      artist: item.artistName || a.artistName || "",
      album: item.albumName || a.albumName || "",
      artwork: artworkOf(item),
      durationMs: item.playbackDuration || a.durationInMillis || null,
      catalogId: pp.catalogId || (pp.isLibrary ? null : pp.id) || null,
      artistId: artistIdOf(item),
      isLibrary: Boolean(pp.isLibrary) || /^i\./.test(String(item.id)) || /^l\./.test(String(item.id)),
    };
  };

  /** The id a song is queued by: a list with a library id in it does not load. */
  var songId = function (item) { var song = slimItem(item); return song.catalogId || song.id; };

  var round = function (n) { return Math.round((n || 0) * 10) / 10; };
  var errorText = function (e) { return String((e && (e.errorCode || e.message)) || e); };

  // A restored queue reports the second it will continue from, not MusicKit's 0.
  var currentTime = function () { return pendingSeek > 0 ? pendingSeek : round(mk.currentPlaybackTime); };

  // Before the first play of a restored queue MusicKit has no nowPlayingItem
  // and no queue position; the song that will play is the start index's.
  var queueIndex = function (q) { return q && q.position >= 0 && !awaitingFirstPlay ? q.position : startIndex; };
  var currentItem = function (m) {
    var q = m.queue;
    return m.nowPlayingItem || (q && q.items && q.items[queueIndex(q)]) || null;
  };

  var snapshot = function () {
    if (!mk) return { ready: false, loaded: loaded };
    var q = mk.queue;
    return {
      ready: true,
      authorized: mk.isAuthorized,
      state: playbackStateName(mk.playbackState),
      isPlaying: wantsToPlay(),
      time: currentTime(),
      duration: round(mk.currentPlaybackDuration),
      queuePosition: q && q.items && q.items.length ? queueIndex(q) : -1,
      queueLength: q ? q.length : 0,
      repeat: mk.repeatMode,
      volume: mk.volume,
      nowPlaying: slimItem(currentItem(mk)),
    };
  };

  // The one element MusicKit plays songs through.
  var audioElement = function () { return document.getElementById("apple-music-player"); };

  // Playing, or stopped for a moment to load more of the song: MusicKit's own
  // isPlaying is false for that moment, and its pause() then does nothing.
  var wantsToPlay = function () {
    if (mk.isPlaying) return true;
    var states = MusicKit.PlaybackStates;
    var s = mk.playbackState;
    if (s !== states.waiting && s !== states.stalled && s !== states.seeking) return false;
    var el = audioElement();
    return Boolean(el && !el.paused);
  };

  // The newest play, song change or skip: `done` once it returned, `paused` when a
  // pause came before that. `second` is where in the song it starts.
  var lastStart = null;
  var isStarting = function () { return Boolean(lastStart && !lastStart.done); };

  var sleep = function (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); };

  // MusicKit does not end a start that was cut off or that failed. Its next stop
  // then waits for that start, for ever, and stop is the first step of a play and
  // of a new queue. So end it here, unless a newer start took its place.
  var endFailedStarts = function (player) {
    if (!player || typeof player.finishPlaybackSequence !== "function") return;
    ["playItemFromEncryptedSource", "playItemFromUnencryptedSource"].forEach(function (name) {
      var start = player[name];
      player[name] = function () {
        var started = start.apply(player, arguments);
        var mine = player._deferredPlay;
        started.catch(function () { if (player._deferredPlay === mine) player.finishPlaybackSequence(); });
        return started;
      };
    });
  };
  // MusicKit makes its player during the first play and puts it here at once.
  var player = window.audioPlayer;
  endFailedStarts(player);
  Object.defineProperty(window, "audioPlayer", {
    configurable: true,
    get: function () { return player; },
    set: function (made) { player = made; endFailedStarts(made); },
  });

  var silence = function () {
    var el = audioElement();
    if (el && !el.paused) el.pause();
  };

  var pause = async function () {
    var cutOff = isStarting();
    if (cutOff) {
      lastStart.paused = true;
      // The song can stay half loaded. The next play loads it again, like a
      // restored queue.
      if (!awaitingFirstPlay && mk.queue && mk.queue.length) {
        startIndex = queueIndex(mk.queue);
        pendingSeek = lastStart.second;
        awaitingFirstPlay = true;
      }
    }
    // MusicKit's pause() first waits for a song that still loads. Silence does not.
    var asked = Promise.resolve(mk.pause());
    asked.catch(function () { /* the element is paused below */ });
    if (cutOff) silence();
    await Promise.race([asked, sleep(1000)]).catch(function () {});
    silence();
  };

  // MusicKit gets the next song ready while the current one plays. When the queue
  // changes, it keeps an old choice if the new next song was ready before, or if
  // there is no next song: about a second of the wrong song is then heard. So
  // name the next song again after each such change, and once more near the end
  // of the song, because an old choice that still loads can land after that.
  // These are MusicKit's own inner parts: without them only this fix is lost.
  var nextChanged = false;
  var nameNextSong = function () {
    if (awaitingFirstPlay || !mk.nowPlayingItem) return;
    try {
      var playback = mk.services.mediaItemPlayback;
      var next = mk.repeatMode === 1 ? null : mk.queue.nextPlayableItem;
      if (!next || next === mk.queue.currentItem) playback.clearNextManifest();
      else if (next.isPreparedToPlay) Promise.resolve(playback.prepareToPlay(next)).catch(function () {});
    } catch (e) { /* see above */ }
  };
  var changedNext = function () {
    nextChanged = true;
    nameNextSong();
  };

  var emitState = function (reason) {
    post({ event: "state", reason: reason, state: snapshot() });
  };

  var wire = function () {
    var on = function (name, fn) { mk.addEventListener(name, fn); };
    on("playbackStateDidChange", function () {
      // Started by a media key, which MusicKit answers itself.
      if (awaitingFirstPlay && mk.isPlaying && !isStarting()) {
        awaitingFirstPlay = false;
        pendingSeek = 0;
      }
      emitState("playbackState");
    });
    on("nowPlayingItemDidChange", function () { emitState("nowPlaying"); });
    on("queueItemsDidChange", function () { emitState("queueItems"); post({ event: "queueChanged" }); });
    on("queuePositionDidChange", function () { emitState("queuePosition"); post({ event: "queueChanged" }); });
    on("repeatModeDidChange", function () { emitState("repeat"); });
    on("playbackVolumeDidChange", function () { emitState("volume"); });
    on("playbackDurationDidChange", function () { emitState("duration"); });
    on("authorizationStatusDidChange", function () {
      post({ event: "authorization", authorized: mk.isAuthorized });
      emitState("authorization");
    });
    on("playbackTimeDidChange", function () {
      var now = Date.now();
      if (now - lastTimeEmit < 1000) return;
      lastTimeEmit = now;
      if (nextChanged && mk.currentPlaybackDuration - currentTime() < 8) {
        nextChanged = false;
        nameNextSong();
      }
      post({ event: "time", time: currentTime(), duration: round(mk.currentPlaybackDuration), isPlaying: wantsToPlay() });
    });
    on("mediaPlaybackError", function (e) {
      post({ event: "playbackError", error: errorText(e) });
    });
  };

  // A station chooses its own songs and stops at the next skip once its queue
  // was changed.
  var isStation = function () {
    var can = mk.capabilities;
    return Boolean(mk.queue && mk.queue.length && can && can.canEditPlaybackQueue === false);
  };
  var refuseStation = function () {
    if (isStation()) throw new Error("A station chooses its own songs, so its list can't be changed.");
  };

  var queueItems = function () {
    var q = mk.queue;
    if (!q) return { position: -1, items: [], editable: false };
    var items = [];
    for (var i = 0; i < q.items.length; i++) items.push(slimItem(q.items[i]));
    return { position: items.length ? queueIndex(q) : -1, items: items, editable: !isStation() };
  };

  // MusicKit reports some failed plays only in a dialog inside this page, which
  // nobody sees, and lets play() return. No song loaded, also a moment later,
  // means it did not play.
  var checkPlaying = async function (mine) {
    if (mk.nowPlayingItem) return;
    await sleep(1500);
    if (lastStart === mine && !mine.paused && !mk.nowPlayingItem) throw new Error("PLAYBACK_FAILED");
  };

  // How many new queues got into the player: DAEX has to know that also when the
  // first song of one does not start.
  var newQueues = 0;

  // `chosenId` is the song to start with. It is looked up in the queue MusicKit
  // built, not trusted to be at `c.index`: MusicKit leaves out songs it cannot
  // play. MusicKit's own shuffle is never on: ADE sends the songs in their order.
  // Resolves to false when a newer queue took over.
  var putQueue = async function (descriptor, c, chosenId) {
    var index = typeof c.index === "number" && c.index > 0 ? c.index : 0;
    // Also 0, or Next would start the first song again in a queue put back paused.
    if (chosenId) descriptor.startWith = index;
    descriptor.startPlaying = false;
    awaitingFirstPlay = false;
    pendingSeek = 0;
    startIndex = 0;
    queueGen += 1;
    var gen = queueGen;
    await mk.setQueue(descriptor);
    if (gen !== queueGen) return false;
    newQueues += 1;
    var q = mk.queue;
    var at = chosenId ? q.indexForItem(chosenId) : 0;
    startIndex = at >= 0 ? at : Math.max(0, Math.min(index, q.length - 1));
    awaitingFirstPlay = true;
    pendingSeek = typeof c.position === "number" && c.position > 0 ? c.position : 0;
    return true;
  };

  // The queue that is on its way from Apple, or null.
  var loadingQueue = null;
  var loadQueue = function (descriptor, c, chosenId) {
    var put = putQueue(descriptor, c, chosenId);
    var over = function () { if (loadingQueue === put) loadingQueue = null; };
    loadingQueue = put;
    put.then(over, over);
    return put;
  };

  // Loading the album or playlist is part of the start: a pause that comes
  // meanwhile leaves the new queue there, paused.
  var setQueueAndMaybePlay = async function (descriptor, c, chosenId) {
    if (c.play === false) {
      await loadQueue(descriptor, c, chosenId);
      return;
    }
    await whileStarting(currentTime(), async function (mine) {
      if (!await loadQueue(descriptor, c, chosenId)) return;
      // Next or Previous came meanwhile, and starts its own song of this queue.
      if (lastStart.waits) return;
      // A song picked in the queue before this one does not stop it; a pause does.
      if (lastStart !== mine) {
        mine.paused = lastStart.paused;
        lastStart = mine;
      }
      if (!mine.paused) await startPlaying(mk, mine);
    });
  };

  // Start the next play of `item` at a second. MusicKit's public option for it
  // (setQueue's startTime) applies to the song after the start index, and a
  // seek after play() lets the song's first moment be heard.
  var startAt = function (m, item, second) {
    var playback = m.services && m.services.mediaItemPlayback;
    if (item && playback && playback.playOptions && typeof playback.playOptions.set === "function") {
      playback.playOptions.set(item.id, { startTime: second });
    }
  };

  // WebKit plays the start of the song for a moment before MusicKit moves it to
  // the second from `startAt`. So the element is silent until it is there, or at
  // most 1.5 s of play. A song that loads slowly does not use up that time.
  // Media events do not bubble, but they can be caught on the way down.
  var endQuiet = function () {};
  var quietUntil = function (second) {
    var el = null;
    var timer = null;
    var on = { play: null, playing: null, seeked: null, timeupdate: null };
    var isThere = function (e) { return !e.seeking && e.currentTime >= second - 1; };
    endQuiet();
    endQuiet = function () {
      clearTimeout(timer);
      Object.keys(on).forEach(function (name) { document.removeEventListener(name, on[name], true); });
      if (el) el.muted = false;
      el = null;
      endQuiet = function () {};
    };
    on.play = function (e) {
      if (el) return;
      if (isThere(e.target)) { endQuiet(); return; }
      el = e.target;
      el.muted = true;
    };
    on.playing = function (e) { if (e.target === el && !timer) timer = setTimeout(endQuiet, 1500); };
    on.seeked = on.timeupdate = function (e) { if (e.target === el && isThere(el)) endQuiet(); };
    Object.keys(on).forEach(function (name) { document.addEventListener(name, on[name], true); });
  };

  // A play from the click to the sound. A pause, or a newer song or skip, that
  // comes in between wins, and what it cuts off is not a failure.
  var whileStarting = async function (second, run) {
    var mine = { second: second, done: false, paused: false };
    lastStart = mine;
    try {
      await run(mine);
    } catch (e) {
      if (lastStart === mine && !mine.paused) throw e;
    } finally {
      mine.done = true;
    }
    if (!mine.paused || lastStart !== mine) return;
    await pause();
    if (lastStart !== mine) return;
    endQuiet();
    // A skip that was paused before MusicKit had moved to its song.
    var q = mk.queue;
    var item = q && q.position >= 0 ? q.item(q.position) : null;
    if (awaitingFirstPlay && item && item === mk.nowPlayingItem) startIndex = q.position;
  };

  var playFromPending = function (m) {
    return whileStarting(currentTime(), function (mine) { return startPlaying(m, mine); });
  };

  // Play. For a queue that has not played yet: its start song, from the second
  // it continues from. A seek that arrives while play() is still loading the
  // song moves `pendingSeek`, so that is read again after play() returns.
  var startPlaying = async function (m, mine) {
    if (!awaitingFirstPlay) {
      await m.play();
      return;
    }
    var q = m.queue;
    endQuiet();
    if (pendingSeek > 0) {
      startAt(m, q && q.item(startIndex), pendingSeek);
      quietUntil(pendingSeek);
    }
    try {
      // Not play(): while the last song is still being stopped, play() returns
      // before the new one is loaded. This stops it first and waits. A station
      // has no songs to point at until it plays.
      if (q && q.length > 0) await m.changeToMediaAtIndex(startIndex);
      else await m.play();
    } catch (e) {
      if (lastStart === mine) endQuiet();
      throw e;
    }
    if (lastStart !== mine || mine.paused) return;
    awaitingFirstPlay = false;
    var at = pendingSeek;
    pendingSeek = 0;
    await checkPlaying(mine);
    if (at > 0 && Math.abs(m.currentPlaybackTime - at) > 2) {
      await m.seekToTime(at);
      lastTimeEmit = 0;
    }
  };

  // Next (1) or Previous (-1) while a list that was just picked still loads. It is
  // meant for that list, so it waits for it; the old queue is about to go.
  var skipInNewQueue = function (step) {
    var newQueue = loadingQueue;
    return whileStarting(0, async function (mine) {
      mine.waits = true;
      if (!await newQueue || !lastStart.waits) return;
      var to = startIndex + step;
      if (to >= 0 && to < mk.queue.length) {
        startIndex = to;
        pendingSeek = 0;
      }
      if (lastStart === mine && !mine.paused) await startPlaying(mk, mine);
    });
  };

  // Start another song of the queue: the one at `index`, or MusicKit's own choice
  // when there is none. (Its skips play the same song again with Repeat One on.)
  var skipTo = function (index, skip) {
    return whileStarting(0, async function () {
      endQuiet();
      awaitingFirstPlay = false;
      pendingSeek = 0;
      if (index >= 0) await mk.changeToMediaAtIndex(index);
      else await skip();
    });
  };

  var needMk = function () {
    if (!mk) throw new Error("not_configured");
    return mk;
  };

  // A song that is already further down moves instead of being there twice:
  // MusicKit loses its place in a queue with the same song in it two times.
  var addSongs = async function (method, asked) {
    var m = needMk();
    refuseStation();
    var ids = (asked || []).map(String);
    var q = m.queue;
    for (var i = q ? q.length - 1 : -1; i > queueIndex(q); i--) {
      if (ids.indexOf(songId(q.item(i))) >= 0) q.splice(i, 1);
    }
    await m[method]({ songs: ids });
    changedNext();
    return queueItems();
  };

  var handlers = {
    configure: async function (c) {
      if (!loaded) throw new Error("musickit_not_loaded");
      if (!mk) {
        mk = await MusicKit.configure({
          developerToken: c.developerToken,
          // MusicKit starts at STANDARD (64 kbps AAC) and moves to HIGH (256)
          // only after reading navigator.connection.downlink, which WebKit
          // does not have, so the macOS host played every song at 64 kbps.
          // Start at HIGH; on Chromium a slow measured link still lowers it.
          bitrate: MusicKit.PlaybackBitrate ? MusicKit.PlaybackBitrate.HIGH : 256,
          // Nobody sees this page: errors go to ADE, not to a dialog here.
          suppressErrorDialog: true,
          app: { name: "DAEX", build: c.appBuild || "1.0.0", icon: location.origin + "/ade-icon.png" },
        });
        // In case a MusicKit release ignores the option: WebKit has no link
        // measurement to defer to, so set it directly there.
        if (!navigator.connection && MusicKit.PlaybackBitrate && mk.bitrate !== MusicKit.PlaybackBitrate.HIGH) {
          mk.bitrate = MusicKit.PlaybackBitrate.HIGH;
        }
        // Signed out (30-second previews), MusicKit stops at each song's end
        // unless this is on. Signed in, it plays the next one either way.
        mk.continuous = true;
        wire();
      }
      if (c.userToken) mk.musicUserToken = c.userToken;
      forgetSavedUserToken();
      if (typeof c.volume === "number") mk.volume = c.volume;
      if (c.repeat === 1 || c.repeat === 2) mk.repeatMode = c.repeat;
      statusEl("MusicKit " + MusicKit.version + " ready");
      return snapshot();
    },
    authorize: async function () {
      var token;
      var m = needMk();
      // MusicKit answers with the sign-in it already has, even one Apple has
      // rejected. ADE only asks when it has none, so this one is stale.
      if (m.isAuthorized) {
        try { await m.unauthorize(); } catch (e) { /* signed out here regardless */ }
      }
      try {
        token = await m.authorize();
      } finally {
        forgetSavedUserToken();
      }
      return { userToken: token || mk.musicUserToken || null, authorized: mk.isAuthorized };
    },
    unauthorize: async function () {
      try {
        await needMk().unauthorize();
      } finally {
        forgetSavedUserToken();
      }
      return snapshot();
    },
    queue: async function () { return queueItems(); },
    playItems: async function (c) {
      needMk();
      var asked = (c.ids || []).map(String).filter(Boolean);
      if (!asked.length) throw new Error("no_items");
      var chosenId = asked[c.index > 0 && c.index < asked.length ? c.index : 0];
      // MusicKit keeps a repeated song only in its last place; keep the first.
      var ids = asked.filter(function (id, i) { return asked.indexOf(id) === i; });
      var descriptor = ids.length === 1 ? { song: ids[0] } : { songs: ids };
      await setQueueAndMaybePlay(descriptor, Object.assign({}, c, { index: ids.indexOf(chosenId) }), chosenId);
      return snapshot();
    },
    playCollection: async function (c) {
      needMk();
      var kind = c.kind === "album" ? "album" : c.kind === "station" ? "station" : "playlist";
      var d = {};
      d[kind] = String(c.id);
      await setQueueAndMaybePlay(d, c);
      return snapshot();
    },
    pause: async function () {
      needMk();
      await pause();
      return snapshot();
    },
    resume: async function () { await playFromPending(needMk()); return snapshot(); },
    toggle: async function () {
      var m = needMk();
      if ((isStarting() && !lastStart.paused) || wantsToPlay()) await pause(); else await playFromPending(m);
      return snapshot();
    },
    next: async function () {
      var m = needMk();
      if (loadingQueue) await skipInNewQueue(1);
      else await skipTo(m.repeatMode === 1 && m.queue ? m.queue.nextPlayableItemIndex : -1, function () { return m.skipToNextItem(); });
      return snapshot();
    },
    prev: async function () {
      var m = needMk();
      var at = currentTime();
      // Like every player: a few seconds in, "previous" restarts the song. A
      // restored queue that has not played yet just starts from 0.
      if (loadingQueue) {
        await skipInNewQueue(-1);
      } else if (at > 3) {
        pendingSeek = 0;
        if (!awaitingFirstPlay) await m.seekToTime(0);
      } else {
        await skipTo(m.repeatMode === 1 && m.queue ? m.queue.previousPlayableItemIndex : -1, function () { return m.skipToPreviousItem(); });
      }
      return snapshot();
    },
    seek: async function (c) {
      var m = needMk();
      var at = Math.max(0, Number(c.position) || 0);
      // A restored queue that has not played yet has no song loaded, and
      // MusicKit drops the seek: move the second it will start from instead.
      if (awaitingFirstPlay) {
        pendingSeek = at;
        return snapshot();
      }
      pendingSeek = 0;
      await m.seekToTime(at);
      lastTimeEmit = 0;
      return snapshot();
    },
    volume: async function (c) { needMk().volume = Math.max(0, Math.min(1, Number(c.value))); return snapshot(); },
    // Put the queue in this order around the song that plays, which goes on. Songs
    // that are not in the queue yet are loaded first. `moved` when the song that
    // plays is not the one at `c.index`, or Up Next changed while the songs
    // loaded: ADE looks again.
    arrange: async function (c) {
      var q = needMk().queue;
      if (loadingQueue) return { moved: true };
      if (isStation()) return { moved: false };
      var ids = c.ids.map(String);
      var before = q.items.map(songId);
      var missing = ids.filter(function (id) { return before.indexOf(id) < 0; });
      if (missing.length) {
        await mk.playLater({ songs: missing });
        // The songs landed at the end of the queue that plays now.
        var end = mk.queue.length;
        var from = end;
        while (from > 0 && end - from < missing.length && missing.indexOf(songId(mk.queue.item(from - 1))) >= 0) from -= 1;
        if (q !== mk.queue || q.items.slice(0, from).map(songId).join() !== before.join()) {
          if (from < end) mk.queue.splice(from, end - from);
          return { moved: true };
        }
      }
      var byId = {};
      q.items.forEach(function (item) { byId[songId(item)] = item; });
      var plays = currentItem(mk);
      if (loadingQueue || !plays || songId(plays) !== ids[c.index]) return { moved: true };
      var order = ids.map(function (id) { return byId[id]; }).filter(Boolean);
      var at = order.indexOf(byId[ids[c.index]]);
      q.updateItems(order);
      startIndex = at;
      q.position = at;
      changedNext();
      return { moved: false };
    },
    repeat: async function (c) {
      var r = Number(c.mode);
      needMk().repeatMode = r === 1 || r === 2 ? r : 0;
      changedNext();
      return snapshot();
    },
    playAt: async function (c) {
      needMk();
      await skipTo(Math.max(0, Number(c.index) || 0));
      return snapshot();
    },
    playNext: async function (c) { return addSongs("playNext", c.ids); },
    playLater: async function (c) { return addSongs("playLater", c.ids); },
    // Changes to the songs after the one that plays.
    editQueue: async function (c) {
      var q = needMk().queue;
      refuseStation();
      var first = queueIndex(q) + 1;
      if (c.op === "clear") {
        if (q.length > first) q.splice(first, q.length - first);
        changedNext();
        return queueItems();
      }
      // The song may have moved up since the list was drawn.
      var isAsked = function (i) { var item = q.item(i); return Boolean(item) && String(item.id) === String(c.id); };
      var at = c.index;
      if (!(at >= first && isAsked(at))) {
        at = first;
        while (at < q.length && !isAsked(at)) at += 1;
      }
      if (at >= q.length) {
        // It played or left meanwhile: the list on screen is old.
        post({ event: "queueChanged" });
        return queueItems();
      }
      var song = q.item(at);
      var to = Math.max(first, Math.min(q.length - 1, Number(c.to) || 0));
      q.splice(at, 1);
      if (c.op === "move") q.splice(to, 0, [song]);
      changedNext();
      return Object.assign(queueItems(), { song: songId(song) });
    },
    // What ADE keeps when it unloads this host, so a relaunch continues the
    // same song at the same second.
    snapshot: async function () {
      var m = needMk();
      var q = queueItems();
      return {
        ids: m.queue ? m.queue.items.map(songId) : [],
        index: q.position,
        position: currentTime(),
        nowPlaying: slimItem(currentItem(m)),
      };
    },
  };

  window.chrome.webview.addEventListener("message", async function (ev) {
    var c;
    try { c = JSON.parse(ev.data); } catch (e) { post({ reply: null, ok: false, error: "bad_json" }); return; }
    var t0 = performance.now();
    var queuesBefore = newQueues;
    try {
      var h = handlers[c.cmd];
      if (!h) throw new Error("unknown_command:" + c.cmd);
      var result = await h(c);
      post({ reply: c.rid || null, cmd: c.cmd, ok: true, ms: Math.round(performance.now() - t0), result: result });
    } catch (e) {
      post({ reply: c.rid || null, cmd: c.cmd, ok: false, ms: Math.round(performance.now() - t0), error: errorText(e), newQueue: newQueues !== queuesBefore });
    }
  });

  document.addEventListener("musickitloaded", function () {
    loaded = true;
    statusEl("MusicKit " + MusicKit.version + " loaded");
    post({ event: "loaded", version: MusicKit.version, origin: location.origin });
  });

  // The CDN script can fail (offline, blocked). Say so instead of hanging.
  setTimeout(function () {
    if (!loaded) post({ event: "loadFailed", error: window.MusicKit ? "musickit_no_event" : "musickit_script_unavailable" });
  }, 20000);
})();
