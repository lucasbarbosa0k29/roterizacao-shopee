"use client";

import React, { useEffect, useRef } from "react";
import { registerArcgisView, type ArcgisViewportRef } from "../lib/arcgis-viewport";

type Props = {
  center?: { lat: number; lng: number } | null;
  onPick: (pos: { lat: number; lng: number }) => void;
  viewport?: ArcgisViewportRef;
};

const APARECIDA_LOTES_URL = "/data/aparecida_lotes.visual.geojson";
const ARCGIS_THEME_ID = "arcgis-theme-light-css";
const ARCGIS_THEME_HREF =
  "https://js.arcgis.com/4.34/@arcgis/core/assets/esri/themes/light/main.css";

let arcgisModulesPromise: Promise<any[]> | null = null;

function loadArcgisModules() {
  if (!arcgisModulesPromise) {
    arcgisModulesPromise = Promise.all([
      import("@arcgis/core/config"),
      import("@arcgis/core/Map"),
      import("@arcgis/core/layers/GeoJSONLayer"),
      import("@arcgis/core/views/MapView"),
      import("@arcgis/core/Graphic"),
      import("@arcgis/core/geometry/Point"),
      import("@arcgis/core/widgets/Search"),
      import("@arcgis/core/renderers/SimpleRenderer"),
      import("@arcgis/core/layers/support/LabelClass"),
    ]);
  }
  return arcgisModulesPromise;
}

function ensureArcgisThemeCss() {
  if (typeof document === "undefined") return;
  if (document.getElementById(ARCGIS_THEME_ID)) return;

  const link = document.createElement("link");
  link.id = ARCGIS_THEME_ID;
  link.rel = "stylesheet";
  link.href = ARCGIS_THEME_HREF;
  document.head.appendChild(link);
}

let sharedView: any = null;
let sharedMap: any = null;
let sharedLotLayer: any = null;
let sharedMarker: any = null;
let sharedSelectedLotGraphic: any = null;
let sharedGraphic: any = null;
let sharedPoint: any = null;
let sharedSearch: any = null;
let sharedClickHandle: any = null;
let latestOnPick: Props["onPick"] | null = null;
let mapInitialized = false;

let suppressNextCenterGoTo = false;
let lastExternalCenterKey = "";

function formatCoord(value: number) {
  return Number(value).toFixed(6);
}

function escapeHtml(value: unknown) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function isMobileViewport() {
  return typeof window !== "undefined" && window.matchMedia("(max-width: 767px)").matches;
}

function configureMobilePopup(view: any) {
  if (!view?.popup || !isMobileViewport()) return;

  try {
    view.popup.dockEnabled = false;
    view.popup.dockOptions = {
      buttonEnabled: false,
      breakpoint: false,
    };
    view.popup.visibleElements = {
      closeButton: true,
      collapseButton: false,
      actionBar: false,
      featureNavigation: false,
    };
  } catch {}
}

function refreshSharedView() {
  if (!sharedView) return;

  try {
    sharedView.resize?.();
  } catch {}

  try {
    sharedView.requestRender?.();
  } catch {}
}

function attachSharedView(container: HTMLDivElement | null) {
  if (!container || !sharedView) return;

  try {
    if (sharedView.container !== container) {
      sharedView.container = container;
    }
    configureMobilePopup(sharedView);
    requestAnimationFrame(refreshSharedView);
  } catch {}
}

function detachSharedView(container: HTMLDivElement | null) {
  if (!container || !sharedView) return;

  try {
    if (sharedView.container === container) {
      sharedView.container = null;
    }
  } catch {}
}

export default function AparecidaArcgisMap({ center, onPick, viewport }: Props) {
  const divRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    latestOnPick = onPick;

    return () => {
      if (latestOnPick === onPick) {
        latestOnPick = null;
      }
    };
  }, [onPick]);

  useEffect(() => {
    ensureArcgisThemeCss();
    const container = divRef.current;
    const viewpoint = viewport?.current.viewpoint?.clone();
    let releaseViewport: (() => void) | undefined;

    if (mapInitialized) {
      if (container && sharedView) {
        attachSharedView(container);
        const view = sharedView;
        releaseViewport = registerArcgisView(viewport, view);

        if (viewpoint) {
          view.viewpoint = viewpoint;
          view.closePopup();
          clearSelectedLot();
          if (sharedMarker) view.graphics.remove(sharedMarker);
          sharedMarker = null;
          suppressNextCenterGoTo = false;
          lastExternalCenterKey = center ? `${center.lat.toFixed(6)},${center.lng.toFixed(6)}` : "";
          if (center) setMarker(center.lat, center.lng);
        } else if (center && Number.isFinite(center.lat) && Number.isFinite(center.lng)) {
          const key = `${center.lat.toFixed(6)},${center.lng.toFixed(6)}`;

          if (key !== lastExternalCenterKey) {
            lastExternalCenterKey = key;
            suppressNextCenterGoTo = false;

            Promise.resolve(view.when?.()).then(() => {
              if (view.container !== container) return;
              try {
                view.goTo(
                  { center: [center.lng, center.lat], zoom: 18 },
                  { animate: false }
                );
              } catch {}

              setMarker(center.lat, center.lng);
            });
          } else {
            setMarker(center.lat, center.lng);
          }
        }
      }
      return () => {
        releaseViewport?.();
        detachSharedView(container);
      };
    }

    let mounted = true;

    (async () => {
      try {
        const [
          { default: esriConfig },
          { default: Map },
          { default: GeoJSONLayer },
          { default: MapView },
          { default: Graphic },
          { default: Point },
          { default: Search },
          { default: SimpleRenderer },
          { default: LabelClass },
        ] = await loadArcgisModules();

        const apiKey = process.env.NEXT_PUBLIC_ARCGIS_API_KEY;
        if (apiKey) esriConfig.apiKey = apiKey;

        if (!mounted || !container) {
          return;
        }

        // Another valid mount may have completed the same async import first.
        if (mapInitialized) {
          attachSharedView(container);
          releaseViewport = registerArcgisView(viewport, sharedView);
          return;
        }
        mapInitialized = true;

        const lotsUrl =
          typeof window !== "undefined"
            ? `${window.location.origin}${APARECIDA_LOTES_URL}`
            : APARECIDA_LOTES_URL;

        if (!sharedLotLayer) {
          sharedLotLayer = new GeoJSONLayer({
            url: lotsUrl,
            title: "mapa_aparecida_local",
            outFields: ["*"],
            visible: true,
            labelsVisible: true,
            labelingInfo: [
              new LabelClass({
                labelExpressionInfo: {
                  expression: `
                    var q = Trim(DefaultValue($feature.num_qdr, ""));
                    var l = Trim(DefaultValue($feature.num_lot, ""));
                    if (IsEmpty(q) || IsEmpty(l)) {
                      return "";
                    }
                    return "Qd " + q + " Lt " + l;
                  `,
                },
                symbol: {
                  type: "text",
                  color: [24, 24, 27, 0.92],
                  haloColor: [245, 241, 232, 0.95],
                  haloSize: 1.2,
                  font: {
                    family: "Arial",
                    size: 9,
                    weight: "normal",
                  },
                },
                labelPlacement: "always-horizontal",
                minScale: 4000,
                maxScale: 0,
              }),
            ],
            renderer: new SimpleRenderer({
              symbol: {
                type: "simple-fill",
                color: [0, 0, 0, 0],
                outline: {
                  color: [38, 38, 38, 0.88],
                  width: 0.7,
                },
              },
            }),
            popupTemplate: {
              title: "Aparecida de Goiania",
              content: [
                {
                  type: "fields",
                  fieldInfos: [
                    { fieldName: "nm_bai", label: "Bairro" },
                    { fieldName: "num_qdr", label: "Quadra" },
                    { fieldName: "num_lot", label: "Lote" },
                  ],
                },
              ],
            },
          });
        }

        if (!sharedMap) {
          sharedMap = new Map({
            basemap: "topo-vector",
          });
        }

        sharedView = new MapView({
          container,
          map: sharedMap,
          ...(viewpoint ? { viewpoint } : {
            center: center ? [center.lng, center.lat] : [-49.2439, -16.8233],
            zoom: center ? 18 : 16,
          }),
        });
        const view = sharedView;
        releaseViewport = registerArcgisView(viewport, view);

        try {
          sharedView.popup.autoPanEnabled = false;
        } catch {}
        configureMobilePopup(sharedView);

        sharedGraphic = Graphic;
        sharedPoint = Point;

        if (!sharedSearch) {
          sharedSearch = new Search({
            view: sharedView,
            includeDefaultSources: true,
          });
          sharedView.ui.add(sharedSearch, "top-right");
        }

        if (!sharedClickHandle) sharedClickHandle = sharedView.on("click", (event: any) => {
          const view = sharedView;
          const clickContainer = view?.container;
          if (!clickContainer) return;

          const p = event?.mapPoint ?? view.toMap({ x: event?.x, y: event?.y });
          if (!p) return;

          const lat = Number(p.latitude ?? p.y);
          const lng = Number(p.longitude ?? p.x);
          if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;

          suppressNextCenterGoTo = true;
          setMarker(lat, lng);
          latestOnPick?.({ lat, lng });

          Promise.resolve(view.hitTest(event, { include: [sharedLotLayer] }))
            .then((hit: any) => {
              if (sharedView !== view || view.container !== clickContainer) return;
              const feature =
                hit?.results?.find((r: any) => r?.graphic?.layer === sharedLotLayer)?.graphic ||
                null;

              if (!feature) {
                clearSelectedLot();
                try {
                  view.popup.close();
                } catch {}
                return;
              }

              highlightSelectedLot(feature);
              openLotPopup(feature, lat, lng);
            })
            .catch((err: any) => {
              console.error("[AparecidaArcgisMap] hitTest failed:", err);
            });
        });

        if (!sharedMap.layers.includes(sharedLotLayer)) {
          sharedMap.add(sharedLotLayer);
        }

        if (center) {
          lastExternalCenterKey = `${center.lat.toFixed(6)},${center.lng.toFixed(6)}`;

          if (!viewpoint) {
            try {
              await view.when?.();
              if (mounted && view.container === container) {
                await view.goTo({ center: [center.lng, center.lat], zoom: 18 }, { animate: false });
              }
            } catch {}
          }
          if (mounted && view.container === container) setMarker(center.lat, center.lng);
        }

        try {
          await sharedLotLayer.when?.();
        } catch (error) {
          console.error("[AparecidaArcgisMap] lot layer failed to load:", error);
        }
      } catch (error) {
        console.error("[AparecidaArcgisMap] init failed:", error);

        try {
          sharedView?.destroy?.();
        } catch {}

        sharedView = null;
        sharedMap = null;
        sharedLotLayer = null;
        sharedSearch = null;
        sharedMarker = null;
        sharedSelectedLotGraphic = null;
        sharedClickHandle = null;
        sharedGraphic = null;
        sharedPoint = null;
        mapInitialized = false;
      }
    })();

    return () => {
      mounted = false;
      releaseViewport?.();
      detachSharedView(container);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const refreshIfAttached = () => {
      if (document.visibilityState === "hidden") return;
      if (sharedView?.container === divRef.current) refreshSharedView();
    };

    document.addEventListener("visibilitychange", refreshIfAttached);
    window.addEventListener("pageshow", refreshIfAttached);
    window.addEventListener("resize", refreshIfAttached);

    return () => {
      document.removeEventListener("visibilitychange", refreshIfAttached);
      window.removeEventListener("pageshow", refreshIfAttached);
      window.removeEventListener("resize", refreshIfAttached);
    };
  }, []);

  useEffect(() => {
    if (!center || !sharedView || !sharedPoint || !sharedGraphic) return;

    if (suppressNextCenterGoTo) {
      suppressNextCenterGoTo = false;
      return;
    }

    const key = `${center.lat.toFixed(6)},${center.lng.toFixed(6)}`;
    if (key === lastExternalCenterKey) {
      setMarker(center.lat, center.lng);
      return;
    }

    lastExternalCenterKey = key;

    try {
      sharedView.goTo(
        { center: [center.lng, center.lat], zoom: 18 },
        { animate: false }
      );
    } catch {}

    setMarker(center.lat, center.lng);
  }, [center]);

  function setMarker(lat: number, lng: number) {
    if (!sharedView || !sharedPoint || !sharedGraphic) return;

    const pt = new sharedPoint({ latitude: lat, longitude: lng });

    if (sharedMarker) {
      sharedView.graphics.remove(sharedMarker);
    }

    sharedMarker = new sharedGraphic({
      geometry: pt,
      symbol: {
        type: "simple-marker",
        style: "circle",
        color: [255, 0, 0, 0.85],
        size: 10,
        outline: { color: [255, 255, 255, 1], width: 2 },
      },
    });

    sharedView.graphics.add(sharedMarker);
  }

  function clearSelectedLot() {
    if (!sharedView || !sharedSelectedLotGraphic) return;

    try {
      sharedView.graphics.remove(sharedSelectedLotGraphic);
    } catch {}

    sharedSelectedLotGraphic = null;
  }

  function highlightSelectedLot(feature: any) {
    if (!sharedView || !sharedGraphic || !feature?.geometry) return;

    clearSelectedLot();

    sharedSelectedLotGraphic = new sharedGraphic({
      geometry: feature.geometry,
      symbol: {
        type: "simple-fill",
        color: [255, 255, 255, 0.04],
        outline: {
          color: [17, 24, 39, 0.98],
          width: 1.6,
        },
      },
    });

    sharedView.graphics.add(sharedSelectedLotGraphic);
  }

  function openLotPopup(feature: any, lat: number, lng: number) {
    if (!sharedView || !feature) return;

    const attrs = feature.attributes || {};
    const bairro = escapeHtml(attrs.nm_bai || "");
    const quadra = escapeHtml(attrs.num_qdr || "");
    const lote = escapeHtml(attrs.num_lot || "");
    const latText = formatCoord(lat);
    const lngText = formatCoord(lng);

    try {
      sharedView.popup.open({
        location: {
          type: "point",
          latitude: lat,
          longitude: lng,
        },
        title: "Aparecida de Goiania",
        content: `
          <div style="font-size:${isMobileViewport() ? "11px" : "13px"}; line-height:1.35; max-width:${isMobileViewport() ? "220px" : "320px"};">
            <div><strong>Coordenadas:</strong> ${latText}, ${lngText}</div>
            <div style="height:6px;"></div>
            <div><strong>Bairro:</strong> ${bairro || "-"}</div>
            <div style="height:6px;"></div>
            <div><strong>Quadra:</strong> ${quadra || "-"}</div>
            <div style="height:6px;"></div>
            <div><strong>Lote:</strong> ${lote || "-"}</div>
          </div>
        `,
      });
    } catch {}
  }

  function goToPin() {
    if (!sharedView || !sharedMarker) return;

    try {
      sharedView.goTo({ target: sharedMarker.geometry, zoom: 18 }, { animate: true });
    } catch {}
  }

  return (
    <div className="relative w-full h-full bg-white">
      <div ref={divRef} className="absolute inset-0" />

      <button
        type="button"
        onClick={goToPin}
        title="Centralizar no ponto"
        className="absolute bottom-20 right-4 z-30 w-11 h-11 rounded-full bg-white shadow-lg border flex items-center justify-center hover:bg-slate-100"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="22"
          height="22"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="12" cy="12" r="7" />
          <circle cx="12" cy="12" r="2" />
          <line x1="12" y1="1" x2="12" y2="5" />
          <line x1="12" y1="19" x2="12" y2="23" />
          <line x1="1" y1="12" x2="5" y2="12" />
          <line x1="19" y1="12" x2="23" y2="12" />
        </svg>
      </button>
    </div>
  );
}
