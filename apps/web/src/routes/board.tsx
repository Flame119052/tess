import { createFileRoute } from "@tanstack/react-router";

import { TessBoardPage } from "../components/tess/TessExcalidrawBoard";

export const Route = createFileRoute("/board")({
  component: TessBoardPage,
});
