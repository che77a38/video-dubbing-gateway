import React from "react";
import {
  AbsoluteFill,
  Audio,
  Sequence,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import { SCENES, getSceneStart, TOTAL_FRAMES } from "./audioConfig";

/** Returns the index of the scene that covers the current frame. */
const useCurrentSceneIndex = () => {
  const frame = useCurrentFrame();
  let accumulated = 0;
  for (let i = 0; i < SCENES.length; i++) {
    accumulated += SCENES[i].durationInFrames;
    if (frame < accumulated) return i;
  }
  return SCENES.length - 1;
};

const COLORS = ["#1a1a2e", "#16213e", "#1b2a41"];

export const TutorialVideo: React.FC = () => {
  const { width, height } = useVideoConfig();
  const frame = useCurrentFrame();
  const sceneIndex = useCurrentSceneIndex();
  const scene = SCENES[sceneIndex];
  const sceneStart = getSceneStart(sceneIndex);
  const localFrame = frame - sceneStart;

  // Entry animation for the scene content.
  const springConfig = { damping: 200, mass: 0.6 };
  const enter = spring({
    frame: localFrame,
    fps: 30,
    config: springConfig,
  });
  const slide = interpolate(enter, [0, 1], [60, 0]);
  const fade = interpolate(enter, [0, 1], [0, 1]);

  // Progress bar across the whole video.
  const progress = Math.min(1, frame / TOTAL_FRAMES);

  return (
    <AbsoluteFill style={{ backgroundColor: COLORS[sceneIndex % COLORS.length] }}>
      {/* ---- Voice track: one clip per scene, exactly aligned ---- */}
      {SCENES.map((s, idx) => (
        <Sequence
          key={s.id}
          from={getSceneStart(idx)}
          durationInFrames={s.durationInFrames}
        >
          <Audio src={staticFile(`audio/${s.audioFile}`)} />
        </Sequence>
      ))}

      {/* ---- Scene content ---- */}
      <AbsoluteFill
        style={{
          justifyContent: "center",
          alignItems: "center",
          opacity: fade,
          transform: `translateY(${slide}px)`,
        }}
      >
        <div
          style={{
            fontSize: 76,
            fontWeight: 800,
            color: "white",
            textAlign: "center",
            maxWidth: width * 0.78,
            lineHeight: 1.25,
            fontFamily: "system-ui, 'Microsoft YaHei', sans-serif",
          }}
        >
          {scene.title}
        </div>
      </AbsoluteFill>

      {/* ---- Subtitle (the spoken line) ---- */}
      <div
        style={{
          position: "absolute",
          bottom: 150,
          left: width * 0.12,
          right: width * 0.12,
          textAlign: "center",
          fontSize: 40,
          lineHeight: 1.5,
          color: "rgba(255,255,255,0.92)",
          fontFamily: "system-ui, 'Microsoft YaHei', sans-serif",
          textShadow: "0 2px 12px rgba(0,0,0,0.6)",
        }}
      >
        {scene.text}
      </div>

      {/* ---- Scene title chip ---- */}
      <div
        style={{
          position: "absolute",
          bottom: 92,
          left: width * 0.12,
          fontSize: 28,
          color: "#7fb3d5",
          fontFamily: "system-ui, 'Microsoft YaHei', sans-serif",
        }}
      >
        {sceneIndex + 1} / {SCENES.length} · {scene.title}
      </div>

      {/* ---- Progress bar ---- */}
      <div
        style={{
          position: "absolute",
          bottom: 60,
          left: width * 0.12,
          right: width * 0.12,
          height: 5,
          backgroundColor: "rgba(255,255,255,0.18)",
          borderRadius: 3,
        }}
      >
        <div
          style={{
            width: `${progress * 100}%`,
            height: "100%",
            backgroundColor: "#3498DB",
            borderRadius: 3,
          }}
        />
      </div>
    </AbsoluteFill>
  );
};
