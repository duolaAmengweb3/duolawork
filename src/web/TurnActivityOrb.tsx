import type { ReactNode } from 'react';
import { ThinkingOrb } from 'thinking-orbs';

export default function TurnActivityOrb({ dark, paused }: { dark: boolean; paused: boolean }): ReactNode {
  return (
    <ThinkingOrb
      state="weaving"
      size={20}
      speed={0.8}
      dotSize={1.4}
      theme={dark ? 'dark' : 'light'}
      color={dark ? '#a6bde5' : '#496594'}
      paused={paused}
    />
  );
}
