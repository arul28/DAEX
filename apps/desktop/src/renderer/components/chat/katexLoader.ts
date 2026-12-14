// Load KaTeX and its stylesheet through one ESM module so Rolldown does not
// emit an empty dynamic-CSS chunk with an undefined `katex_min_exports` binding.
import "katex/dist/katex.min.css";
export { default } from "katex";
