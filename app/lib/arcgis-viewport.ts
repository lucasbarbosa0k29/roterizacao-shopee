import type MapView from "@arcgis/core/views/MapView";
import type Viewpoint from "@arcgis/core/Viewpoint";
import type { RefObject } from "react";

export type ArcgisViewportRef = RefObject<{
  view: MapView | null;
  viewpoint: Viewpoint | null;
}>;

export function registerArcgisView(viewport: ArcgisViewportRef | undefined, view: MapView) {
  if (!viewport) return;
  viewport.current.view = view;
  return () => {
    if (viewport.current.view === view) viewport.current.view = null;
  };
}
