/**
 * The memory a DAEX Cloud computer has left, in KB, as both of its memory
 * guards read it (`laneSetupMemoryGuard.ts`, `cloudMemoryGuard.ts` in the
 * CLI): a `sh` function `headroom <meminfo> <mm_stat>` that prints one number,
 * or nothing when the file has no `MemAvailable`.
 *
 * A standard computer has no swap: this is `MemAvailable`, as it always was.
 * A full computer has zram (`ade-entrypoint.sh`): swap that lives in its own
 * memory, compressed. The kernel starts to swap long after either guard's
 * floor, so `MemAvailable` alone stopped builds zram had room for. Each page
 * it takes gives back only what compression saves, so free swap counts for
 * that part: what it saved so far (`mm_stat`: the bytes stored, and the memory
 * they use), at most two thirds, and a half until it holds enough to tell.
 * Pages that don't compress save nothing, and then only `MemAvailable` counts.
 */
export const CLOUD_MEMORY_HEADROOM_SH = [
  "headroom() {",
  "  awk -v zram=\"$2\" '",
  "    /^MemAvailable:/ { left = $2 }",
  "    /^SwapFree:/ { swap = $2 }",
  "    END {",
  "      if (left == \"\") exit",
  "      if (swap > 0) {",
  "        saved = 1 / 2",
  "        if ((getline line < zram) > 0 && split(line, stat, \" \") >= 3 && stat[1] >= 67108864) {",
  "          saved = 1 - stat[3] / stat[1]",
  "          if (saved > 2 / 3) saved = 2 / 3",
  "          if (saved < 0) saved = 0",
  "        }",
  "        left += swap * saved",
  "      }",
  "      printf \"%d\\n\", left",
  "    }' \"$1\"",
  "}",
].join("\n");

/** What `headroom` reads on a running computer; the second file is there only with zram. */
export const CLOUD_MEMORY_HEADROOM_FILES = "/proc/meminfo /sys/block/zram0/mm_stat";
