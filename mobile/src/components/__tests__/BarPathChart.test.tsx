import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import Svg, { Polyline } from 'react-native-svg';

import type { PathPoint } from '@/domain/barPath';

import { BarPathChart } from '../BarPathChart';

it('does not render SVG before layout width is known or with fewer than two points', async () => {
  let empty!: ReactTestRenderer;
  await act(async () => {
    empty = create(<BarPathChart path={[]} reps={[]} included={[]} color="#e11d48" />);
  });
  expect(empty.toJSON()).toBeNull();

  let unmeasured!: ReactTestRenderer;
  await act(async () => {
    unmeasured = create(
      <BarPathChart
        path={[
          { t: 0, h: 0.5, v: 0 },
          { t: 1, h: 1.0, v: 0.5 },
        ]}
        reps={[]}
        included={[]}
        color="#e11d48"
      />,
    );
  });
  expect(unmeasured.root.findAllByType(Svg)).toHaveLength(0);
  await act(async () => {
    empty.unmount();
    unmeasured.unmount();
  });
});

it('handles tens of thousands of path points without call-stack overflow', async () => {
  const n = 150_000;
  const path: PathPoint[] = new Array(n);
  for (let i = 0; i < n; i++) {
    path[i] = { t: i / 240, h: 0.5 + 0.4 * Math.sin(i / 500), v: 0 };
  }

  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(<BarPathChart path={path} reps={[{ start: 1, end: 2, mv: 0.8, mpv: 0.8, pv: 1, romCm: 40, flags: [] }]} included={[true]} color="#e11d48" />);
  });
  const box = r.root.find((node) => typeof node.props.onLayout === 'function');
  await act(async () => box.props.onLayout({ nativeEvent: { layout: { width: 320, height: 150 } } }));

  const poly = r.root.findByType(Polyline);
  expect(typeof poly.props.points).toBe('string');
  expect(poly.props.points.length).toBeGreaterThan(0);
  await act(async () => r.unmount());
});
