import { useWindowDimensions } from 'react-native';

// G-A2: with iOS Larger Text turned up, a row that puts text beside a badge
// or a price no longer fits on a small iPhone, and the badge or price was
// pushed off the edge. From this text size up, such rows stack instead.
// iOS reports about 1.35 for the largest normal size (xxxLarge) and up to
// about 3.1 for the largest accessibility size; the default is 1.0.
export const LARGE_TEXT_SCALE = 1.3;

export function isLargeFontScale(fontScale) {
  return Number(fontScale) >= LARGE_TEXT_SCALE;
}

// Re-renders when the user changes the text size (React Native updates the
// window dimensions, which carry the font scale).
export default function useLargeText() {
  const { fontScale } = useWindowDimensions();
  return isLargeFontScale(fontScale);
}
