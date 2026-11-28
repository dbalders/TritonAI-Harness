import { msg } from "gt-react";

// TritonAI keeps its own empty-composer copy in place of upstream's default placeholder.
export const DISCONNECTED_COMPOSER_PLACEHOLDER = msg(
  "Ask for changes, send follow-ups, or attach files",
);
