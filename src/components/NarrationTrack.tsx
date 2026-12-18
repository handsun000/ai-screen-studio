import React from "react";
import { AbsoluteFill, Audio, Sequence, staticFile, useCurrentFrame } from "remotion";
import type { EditPlan, NarrationCue } from "../types";

interface NarrationTrackProps {
  editPlan: EditPlan;
}

const FADE_IN_MS = 140;
const FADE_OUT_MS = 160;

export const NarrationTrack: React.FC<NarrationTrackProps> = ({ editPlan }) => {
  const frame = useCurrentFrame();
  const narration = editPlan.narration;

  if (!narration || !narration.cues || narration.cues.length === 0) {
    return null;
  }

  const playAudio = narration.enabled !== false;
  const showSubtitles = narration.showSubtitles !== false;

  if (!playAudio && !showSubtitles) {
    return null;
  }

  // Both audio <Sequence> and subtitles run on the composition timeline (compTimeMs),
  // where cue.startMs and cue.endMs are synchronized with editPlan.timeRegions.
  const compTimeMs = (frame / editPlan.fps) * 1000;

  let activeCue: NarrationCue | null = null;
  let subtitleOpacity = 0;

  if (showSubtitles) {
    for (let idx = 0; idx < narration.cues.length; idx++) {
      const cue = narration.cues[idx];
      if (!cue.text || !cue.text.trim()) continue;
      if (compTimeMs >= cue.startMs && compTimeMs <= cue.endMs) {
        activeCue = cue;
        const intoMs = compTimeMs - cue.startMs;
        const remainMs = cue.endMs - compTimeMs;
        const fadeIn = Math.min(1, Math.max(0, intoMs / FADE_IN_MS));
        const fadeOut = Math.min(1, Math.max(0, remainMs / FADE_OUT_MS));
        subtitleOpacity = Math.min(fadeIn, fadeOut);
        break;
      }
    }
  }

  const subStyle = narration.subtitleStyle || {};
  const vPos = subStyle.verticalPosition === "top" || subStyle.verticalPosition === "middle" ? subStyle.verticalPosition : "bottom";
  const hAlign = subStyle.horizontalAlign === "left" || subStyle.horizontalAlign === "right" ? subStyle.horizontalAlign : "center";
  const fontSizePx = Math.min(34, Math.max(18, Number(subStyle.fontSize) || 25));
  const bgOpacity = Math.min(1, Math.max(0, subStyle.bgOpacity ?? 0.86));
  const textColor = /^#[0-9a-fA-F]{6}$/.test(String(subStyle.textColor || "")) ? String(subStyle.textColor) : "#F8FAFC";
  const justifyContent = hAlign === "left" ? "flex-start" : hAlign === "right" ? "flex-end" : "center";
  const slideShift = Math.round((1 - subtitleOpacity) * 6);
  const posStyle: React.CSSProperties =
    vPos === "top"
      ? { top: 24, transform: `translateY(${slideShift}px)` }
      : vPos === "middle"
        ? { top: "50%", transform: `translateY(calc(-50% + ${slideShift}px))` }
        : { bottom: 22, transform: `translateY(${slideShift}px)` };

  return (
    <AbsoluteFill style={{ pointerEvents: "none" }}>
      {playAudio &&
        narration.cues.map((cue) => {
          if (!cue.audioFile) return null;
          const startFrame = Math.max(0, Math.round((cue.startMs / 1000) * editPlan.fps));
          const endFrame = Math.max(startFrame + 6, Math.round((cue.endMs / 1000) * editPlan.fps));
          const durationFrames = Math.max(10, endFrame - startFrame + 15);
          return (
            <Sequence
              key={`narration-audio-${cue.id}`}
              from={startFrame}
              durationInFrames={durationFrames}
            >
              <Audio src={staticFile(cue.audioFile)} volume={1.0} />
            </Sequence>
          );
        })}

      {showSubtitles && activeCue && activeCue.text && activeCue.text.trim().length > 0 && subtitleOpacity > 0.02 && (
        <div
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            display: "flex",
            justifyContent,
            alignItems: "center",
            padding: "0 48px",
            opacity: subtitleOpacity,
            ...posStyle,
          }}
        >
          <div
            style={{
              maxWidth: 1320,
              background: `rgba(15, 23, 42, ${bgOpacity})`,
              border: bgOpacity > 0.08 ? "1px solid rgba(148, 163, 184, 0.32)" : "none",
              borderRadius: 12,
              padding: "11px 26px",
              boxShadow: bgOpacity > 0.08 ? "0 12px 32px rgba(0, 0, 0, 0.45)" : "none",
              color: textColor,
              textShadow: bgOpacity < 0.35 ? "0 2px 8px rgba(0, 0, 0, 0.9)" : undefined,
              fontFamily:
                "'Pretendard', 'Noto Sans KR', 'Malgun Gothic', 'Apple SD Gothic Neo', sans-serif",
              fontSize: fontSizePx,
              fontWeight: 600,
              letterSpacing: "-0.01em",
              lineHeight: 1.38,
              textAlign: hAlign,
              wordBreak: "keep-all",
            }}
          >
            {activeCue.text}
          </div>
        </div>
      )}
    </AbsoluteFill>
  );
};
