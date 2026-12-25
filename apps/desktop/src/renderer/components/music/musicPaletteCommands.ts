import { musicActions, musicAvailable, readMusicState } from "./musicStore";

/** Music in the command palette. Read when the palette lists its commands: it follows the song only then. */
export function musicPaletteCommands() {
  if (!musicAvailable()) return [];
  const state = readMusicState();
  const playback = state?.playback;
  const song = playback?.nowPlaying;
  const other = state?.provider === "spotify" ? "apple" : "spotify";
  const keywords = ["music", "song", "player", "apple music", "spotify"];
  const group = "Music";
  return [
    { id: "music-open", title: "Go to Music", hint: song ? `${song.title} · ${song.artist}` : state?.provider === "spotify" ? "What the Spotify app plays" : "Your library, search, and what plays now", keywords, group, run: () => musicActions.open() },
    {
      id: "music-other",
      title: other === "spotify" ? "Open Spotify" : "Open Apple Music",
      hint: other === "spotify" ? "Show and control the Spotify app" : "Your library, search and playlists",
      keywords,
      group,
      run: () => {
        musicActions.open();
        void musicActions.selectProvider(other);
      },
    },
    ...(song && playback
      ? [
          { id: "music-toggle", title: playback.isPlaying ? "Pause music" : "Play music", hint: `${song.title} · ${song.artist}`, keywords: [...keywords, "play", "pause", "resume", "stop"], group, run: () => void musicActions.toggle() },
          { id: "music-next", title: "Next song", hint: "Skip this one", keywords: [...keywords, "skip"], group, run: () => void musicActions.next() },
          { id: "music-previous", title: "Previous song", hint: "Or this one from its start", keywords: [...keywords, "back"], group, run: () => void musicActions.previous() },
          ...(state.app?.can.shuffle === false
            ? []
            : [{ id: "music-shuffle", title: playback.shuffle ? "Turn shuffle off" : "Turn shuffle on", hint: playback.shuffle ? "Back to the list's own order" : "Mix the whole list", keywords: [...keywords, "random"], group, run: () => void musicActions.setShuffle(!playback.shuffle) }]),
        ]
      : []),
  ];
}
