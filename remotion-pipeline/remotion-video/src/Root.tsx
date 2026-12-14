import React from "react";
import { Composition } from "remotion";
import { TutorialVideo } from "./TutorialVideo";
import { TOTAL_FRAMES, FPS } from "./audioConfig";

export const RemotionRoot: React.FC = () => {
  return (
    <Composition
      id="Tutorial"
      component={TutorialVideo}
      fps={FPS}
      // Duration comes from the generated audio, so the video always matches
      // the voice track exactly.
      durationInFrames={TOTAL_FRAMES}
      width={1920}
      height={1080}
    />
  );
};
