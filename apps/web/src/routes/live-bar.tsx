import { createFileRoute } from "@tanstack/react-router";

import { LiveBarPage } from "../components/live/LiveBar";

export const Route = createFileRoute("/live-bar")({
  component: LiveBarPage,
});
