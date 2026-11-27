// Direct web URL navigation to native-only camera, pose/frame analysis, replay and bar-tracking routes shows a clear
// fallback notice with a working back button without touching native-only hooks, expo-file-system, or WebView.
import { Text } from 'react-native';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

import Analyse from '../measure/analyse';
import TestCamera from '../measure/camera';
import Replay from '../measure/replay';
import TechniqueAnalyse from '../technique/analyse';
import TechniqueCamera from '../technique/camera';
import Technique from '../technique/index';
import TrackSet from '../vbt/track';

const mockRouter = {
  back: jest.fn(),
  replace: jest.fn(),
  push: jest.fn(),
  dismiss: jest.fn(),
  canGoBack: jest.fn(() => true),
};

jest.mock('@/media/runtime', () => ({ isWeb: true }));
jest.mock('react-native-safe-area-context', () => jest.requireActual('react-native-safe-area-context/jest/mock').default);
jest.mock('expo-haptics', () => ({ selectionAsync: jest.fn(), notificationAsync: jest.fn(), NotificationFeedbackType: { Success: 'success' } }));
jest.mock('expo-router', () => ({
  get router() {
    return mockRouter;
  },
  useLocalSearchParams: () => {
    throw new Error('useLocalSearchParams should not run on web-guarded routes');
  },
  useFocusEffect: () => {
    throw new Error('useFocusEffect should not run on web-guarded routes');
  },
  Stack: { Screen: () => null },
}));
jest.mock('expo-sqlite', () => ({
  useSQLiteContext: () => {
    throw new Error('useSQLiteContext should not run on web-guarded routes');
  },
}));
jest.mock('expo-video', () => ({
  useVideoPlayer: () => {
    throw new Error('useVideoPlayer should not run on web-guarded routes');
  },
  VideoView: () => {
    throw new Error('VideoView should not render on web-guarded routes');
  },
}));
jest.mock('expo-keep-awake', () => ({
  useKeepAwake: () => {
    throw new Error('useKeepAwake should not run on web-guarded routes');
  },
}));
jest.mock('expo-screen-orientation', () => ({
  lockAsync: () => {
    throw new Error('ScreenOrientation.lockAsync should not run on web-guarded routes');
  },
  OrientationLock: { LANDSCAPE: 'LANDSCAPE', DEFAULT: 'DEFAULT', PORTRAIT_UP: 'PORTRAIT_UP' },
}));
jest.mock('expo-file-system', () => ({
  get Paths() {
    throw new Error('expo-file-system Paths is unavailable on web');
  },
  File: class {
    constructor() {
      throw new Error('expo-file-system File is unavailable on web');
    }
  },
  Directory: class {
    constructor() {
      throw new Error('expo-file-system Directory is unavailable on web');
    }
  },
}));
jest.mock('react-native-webview', () => ({
  WebView: () => {
    throw new Error('react-native-webview is unavailable on web');
  },
}));

function texts(root: ReactTestInstance): string {
  return root
    .findAllByType(Text)
    .map((t) => [t.props.children].flat(Infinity).filter((c) => typeof c === 'string' || typeof c === 'number').join(''))
    .join('\n');
}

function findButton(root: ReactTestInstance, label: string) {
  return root.find((x) => typeof x.props.onPress === 'function' && (x.props.accessibilityLabel === label || x.findAllByType(Text).some((t) => t.props.children === label)));
}

const ROUTES: [string, React.ComponentType][] = [
  ['/technique', Technique],
  ['/technique/camera', TechniqueCamera],
  ['/technique/analyse', TechniqueAnalyse],
  ['/measure/camera', TestCamera],
  ['/measure/analyse', Analyse],
  ['/measure/replay', Replay],
  ['/vbt/track', TrackSet],
];

let r: ReactTestRenderer | null = null;

beforeEach(() => {
  mockRouter.back.mockClear();
  mockRouter.replace.mockClear();
  mockRouter.canGoBack.mockReset();
  mockRouter.canGoBack.mockReturnValue(true);
});

afterEach(async () => {
  if (r) {
    await act(async () => r!.unmount());
    r = null;
  }
});

describe.each(ROUTES)('%s on web', (_path, Screen) => {
  it('renders a clear Chinese fallback notice without crashing and navigates back cleanly', async () => {
    await act(async () => {
      r = create(<Screen />);
    });

    const shown = texts(r!.root);
    expect(shown).toContain('网页版暂不支持此功能');
    expect(shown).toContain('Expo Go');

    const backBtn = findButton(r!.root, '返回');
    await act(async () => backBtn.props.onPress());
    expect(mockRouter.back).toHaveBeenCalledTimes(1);
    expect(mockRouter.replace).not.toHaveBeenCalled();

    mockRouter.back.mockClear();
    mockRouter.canGoBack.mockReturnValue(false);
    await act(async () => backBtn.props.onPress());
    expect(mockRouter.back).not.toHaveBeenCalled();
    expect(mockRouter.replace).toHaveBeenCalledWith('/');
  });
});
