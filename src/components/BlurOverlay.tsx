import React from "react";
import { useCurrentFrame } from "remotion";
import type { BlurRegion, EditPlan } from "../types";
import { videoTimeMsToCompTimeMs } from "./FrameMapper";

interface BlurOverlayProps {
  blurRegions?: BlurRegion[];
  editPlan: EditPlan;
  viewportWidth: number;
  viewportHeight: number;
  windowWidth: number;
  windowHeight: number;
}

export const BlurOverlay: React.FC<BlurOverlayProps> = ({
  blurRegions,
  editPlan,
  viewportWidth,
  viewportHeight,
  windowWidth,
  windowHeight,
}) => {
  const frame = useCurrentFrame();
  const fps = Math.max(1, editPlan.fps || 30);
  const compTimeMs = (frame / fps) * 1000;

  // 1. 빠른 탈출: 블러 영역이 없으면 렌더링 생략 (오버헤드 0)
  if (!blurRegions || blurRegions.length === 0) {
    return null;
  }

  // 2. 오프닝 슬라이드 진행 중에는 본문 블러 마스킹 숨김
  const bakedIntroDurationMs = editPlan.narration?.introBakedIntoVideo
    ? Number(editPlan.narration.bakedIntroDurationMs || 0)
    : 0;
  if (bakedIntroDurationMs > 0 && compTimeMs < bakedIntroDurationMs - 40) {
    return null;
  }

  // 3. 뷰포트 대비 FloatingWindow 스케일 비율 계산
  const effectiveVw = viewportWidth && viewportWidth > 0 ? viewportWidth : 1920;
  const effectiveVh = viewportHeight && viewportHeight > 0 ? viewportHeight : 1080;
  const scaleX = windowWidth / effectiveVw;
  const scaleY = windowHeight / effectiveVh;

  return (
    <div
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        width: windowWidth,
        height: windowHeight,
        pointerEvents: "none",
        zIndex: 5, // 비디오 위, 가상 마우스 커서(zIndex 10) 아래 배치
      }}
    >
      {blurRegions.map((region, idx) => {
        // 활성 시간 구간 체크 (비디오 시간 ms -> 합성 타임라인 compTimeMs 매핑)
        const hasStart = region.startMs != null && region.startMs > 0;
        const hasEnd = region.endMs != null && region.endMs > 0;

        let compStartMs = 0;
        let compEndMs = Infinity;

        if (hasStart) {
          compStartMs = videoTimeMsToCompTimeMs(region.startMs!, editPlan);
        }
        if (hasEnd) {
          compEndMs = videoTimeMsToCompTimeMs(region.endMs!, editPlan);
        }

        // 시간 구간 외이면 미노출
        if (compTimeMs < compStartMs || compTimeMs > compEndMs) {
          return null;
        }

        // 페이드인/페이드아웃 부드러운 전환 (120ms 트랜지션)
        let opacity = region.opacity != null ? Math.max(0, Math.min(1, region.opacity)) : 1.0;
        const FADE_WINDOW_MS = 120;
        if (hasStart && compTimeMs - compStartMs < FADE_WINDOW_MS) {
          opacity *= (compTimeMs - compStartMs) / FADE_WINDOW_MS;
        } else if (hasEnd && compEndMs - compTimeMs < FADE_WINDOW_MS) {
          opacity *= (compEndMs - compTimeMs) / FADE_WINDOW_MS;
        }

        const left = Math.round(region.x * scaleX);
        const top = Math.round(region.y * scaleY);
        const width = Math.max(4, Math.round(region.width * scaleX));
        const height = Math.max(4, Math.round(region.height * scaleY));
        const radius = region.borderRadius != null ? region.borderRadius : 6;
        const blurRadius = region.blurRadius != null ? Math.max(2, region.blurRadius) : 16;
        const styleMode = region.style || "blur";

        // 스타일별 비주얼 속성 분기
        let filterStyle: React.CSSProperties = {
          backdropFilter: `blur(${blurRadius}px)`,
          WebkitBackdropFilter: `blur(${blurRadius}px)`,
          backgroundColor: "rgba(255, 255, 255, 0.18)",
          border: "1px solid rgba(255, 255, 255, 0.25)",
          boxShadow: "0 4px 16px rgba(0, 0, 0, 0.12)",
        };

        if (styleMode === "frosted") {
          filterStyle = {
            backdropFilter: `blur(${blurRadius + 4}px) saturate(180%)`,
            WebkitBackdropFilter: `blur(${blurRadius + 4}px) saturate(180%)`,
            backgroundColor: "rgba(255, 255, 255, 0.38)",
            border: "1px solid rgba(255, 255, 255, 0.5)",
            boxShadow: "0 6px 20px rgba(0, 0, 0, 0.15)",
          };
        } else if (styleMode === "blackout") {
          filterStyle = {
            backdropFilter: `blur(${Math.min(8, blurRadius)}px)`,
            WebkitBackdropFilter: `blur(${Math.min(8, blurRadius)}px)`,
            backgroundColor: "rgba(18, 20, 24, 0.94)",
            border: "1px solid rgba(255, 255, 255, 0.15)",
            boxShadow: "0 4px 16px rgba(0, 0, 0, 0.3)",
          };
        } else if (styleMode === "pixelate") {
          filterStyle = {
            backdropFilter: `blur(${blurRadius * 1.5}px) contrast(140%)`,
            WebkitBackdropFilter: `blur(${blurRadius * 1.5}px) contrast(140%)`,
            backgroundColor: "rgba(240, 240, 248, 0.45)",
            backgroundImage: "radial-gradient(rgba(0, 0, 0, 0.22) 1.5px, transparent 0)",
            backgroundSize: "6px 6px",
            border: "1px solid rgba(255, 255, 255, 0.35)",
            boxShadow: "0 4px 16px rgba(0, 0, 0, 0.15)",
          };
        }

        return (
          <div
            key={region.id || `blur-${idx}`}
            style={{
              position: "absolute",
              left,
              top,
              width,
              height,
              borderRadius: radius,
              opacity,
              overflow: "hidden",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              boxSizing: "border-box",
              ...filterStyle,
            }}
          >
            {region.label && width >= 50 && height >= 20 && (
              <span
                style={{
                  fontSize: Math.max(9, Math.min(12, Math.round(11 * scaleX))),
                  fontWeight: 700,
                  color: styleMode === "blackout" ? "#FF9600" : "#222",
                  backgroundColor:
                    styleMode === "blackout"
                      ? "rgba(255, 255, 255, 0.12)"
                      : "rgba(255, 255, 255, 0.7)",
                  padding: "2px 6px",
                  borderRadius: 4,
                  letterSpacing: "0.5px",
                  textTransform: "uppercase",
                  userSelect: "none",
                }}
              >
                {region.label}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
};
