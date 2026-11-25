import React from "react";
import { AbsoluteFill, OffthreadVideo, Sequence, staticFile, useCurrentFrame } from "remotion";
import { Background } from "./backgrounds/Background";
import { FloatingWindow, getFloatingWindowDimensions } from "./components/FloatingWindow";
import { SyntheticCursor } from "./components/SyntheticCursor";
import { CameraTransform } from "./components/CameraTransform";
import { SoundEffects } from "./components/SoundEffects";
import { NarrationTrack } from "./components/NarrationTrack";
import { IntroTocOverlay } from "./components/IntroTocOverlay";
import { BlurOverlay } from "./components/BlurOverlay";
import { mergeContiguousTimeRegions } from "./components/FrameMapper";
import type { EditPlan, MomentsFile } from "./types";

const WIDTH = 1920;
const HEIGHT = 1080;

interface ScreenDemoProps {
  editPlan: EditPlan;
  moments: MomentsFile;
  videoFileName: string;
  showCursor?: boolean;
  showSfx?: boolean;
}

export const ScreenDemo: React.FC<ScreenDemoProps> = ({
  editPlan,
  moments,
  videoFileName,
  showCursor = true,
  showSfx = true,
}) => {
  const frame = useCurrentFrame();
  const compTimeMs = (frame / Math.max(1, editPlan.fps || 30)) * 1000;
  const isDuringBakedIntro =
    Boolean(editPlan.narration?.introBakedIntoVideo) &&
    Number(editPlan.narration?.bakedIntroDurationMs || 0) > 0 &&
    compTimeMs < Number(editPlan.narration?.bakedIntroDurationMs || 0) - 40;

  const videoSrc = staticFile(videoFileName);
  const mergedRegions = mergeContiguousTimeRegions(editPlan.timeRegions);
  const hasTimeWarp = mergedRegions.some((r) => Math.abs(r.speed - 1.0) > 0.001);
  const { windowWidth, windowHeight } = getFloatingWindowDimensions(
    moments.metadata.viewportWidth,
    moments.metadata.viewportHeight
  );
  const effectiveWindowWidth = isDuringBakedIntro ? WIDTH : windowWidth;
  const effectiveWindowHeight = isDuringBakedIntro ? HEIGHT : windowHeight;

  return (
    <AbsoluteFill>
      <Background />

      <CameraTransform
        editPlan={editPlan}
        moments={moments.moments}
        canvasWidth={WIDTH}
        canvasHeight={HEIGHT}
        viewportWidth={moments.metadata.viewportWidth}
        viewportHeight={moments.metadata.viewportHeight}
      >
        <FloatingWindow
          width={WIDTH}
          height={HEIGHT}
          windowWidth={windowWidth}
          windowHeight={windowHeight}
          fullBleed={isDuringBakedIntro}
        >
          {hasTimeWarp ? (
            mergedRegions.map((region, idx) => (
              <Sequence
                key={`video-region-${idx}-${region.compStartFrame}`}
                from={region.compStartFrame}
                durationInFrames={Math.max(1, region.compEndFrame - region.compStartFrame)}
                layout="none"
              >
                <OffthreadVideo
                  src={videoSrc}
                  startFrom={region.videoStartFrame}
                  playbackRate={Math.max(0.0005, region.speed)}
                  muted
                  style={{
                    width: effectiveWindowWidth,
                    height: effectiveWindowHeight,
                    objectFit: "fill",
                  }}
                />
              </Sequence>
            ))
          ) : (
            <OffthreadVideo
              src={videoSrc}
              startFrom={0}
              playbackRate={1}
              muted
              style={{
                width: effectiveWindowWidth,
                height: effectiveWindowHeight,
                objectFit: "fill",
              }}
            />
          )}
          <BlurOverlay
            blurRegions={editPlan.blurRegions}
            editPlan={editPlan}
            viewportWidth={moments.metadata.viewportWidth}
            viewportHeight={moments.metadata.viewportHeight}
            windowWidth={effectiveWindowWidth}
            windowHeight={effectiveWindowHeight}
          />
          {showCursor && (
            <SyntheticCursor
              moments={moments.moments}
              metadata={moments.metadata}
              editPlan={editPlan}
              windowWidth={windowWidth}
              windowHeight={windowHeight}
              viewportWidth={moments.metadata.viewportWidth}
              viewportHeight={moments.metadata.viewportHeight}
            />
          )}
        </FloatingWindow>
      </CameraTransform>

      <IntroTocOverlay editPlan={editPlan} />

      <NarrationTrack editPlan={editPlan} />

      {showSfx && (
        <SoundEffects editPlan={editPlan} moments={moments} />
      )}
    </AbsoluteFill>
  );
};
