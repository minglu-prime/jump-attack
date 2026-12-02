import fs from 'fs';
import path from 'path';
import { StyleSheet, Text } from 'react-native';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { OutcomeButtons } from '@/components/OutcomeButtons';
import { Button, Chip } from '@/components/ui';

const SRC = path.join(__dirname, '../..');

function tsxFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' || e.name === 'testing' ? [] : tsxFiles(p);
    return e.name.endsWith('.tsx') ? [p] : [];
  });
}

describe('adaptive button sizing', () => {
  it('Button uses minHeight with vertical padding and centered text so long labels never clip', async () => {
    const label = 'Exportieren aller Sprung- und Trainingsdaten für diesen Athleten';
    let r!: ReactTestRenderer;
    await act(async () => {
      r = create(<Button label={label} onPress={() => {}} />);
    });

    const pressable = r.root.findAll((n) => typeof n.props.onPress === 'function' && n.props.style)[0];
    const text = r.root.findByType(Text);
    const pressableStyle = StyleSheet.flatten(pressable.props.style);
    const textStyle = StyleSheet.flatten(text.props.style);

    expect(pressableStyle.height).toBeUndefined();
    expect(pressableStyle.minHeight).toBeGreaterThanOrEqual(48);
    expect(pressableStyle.paddingVertical).toBeGreaterThan(0);
    expect(textStyle.textAlign).toBe('center');
  });

  it('Chip uses minHeight with vertical padding and centered text so long labels never clip', async () => {
    const label = 'Switch to automatically detected jump #2 · 640 ms';
    let r!: ReactTestRenderer;
    await act(async () => {
      r = create(<Chip label={label} selected={false} onPress={() => {}} />);
    });

    const pressable = r.root.findAll((n) => typeof n.props.onPress === 'function' && n.props.style)[0];
    const text = r.root.findByType(Text);
    const pressableStyle = StyleSheet.flatten(pressable.props.style);
    const textStyle = StyleSheet.flatten(text.props.style);

    expect(pressableStyle.height).toBeUndefined();
    expect(pressableStyle.minHeight).toBeGreaterThanOrEqual(36);
    expect(pressableStyle.paddingVertical).toBeGreaterThan(0);
    expect(textStyle.textAlign).toBe('center');
  });

  it('OutcomeButtons use minHeight with padding and centered text', async () => {
    let r!: ReactTestRenderer;
    await act(async () => {
      r = create(<OutcomeButtons onPick={() => {}} height={64} />);
    });

    const pressables = r.root.findAll((n) => typeof n.props.onPress === 'function' && n.props.style);
    expect(pressables.length).toBeGreaterThan(0);
    for (const p of pressables) {
      const style = StyleSheet.flatten(p.props.style);
      expect(style.height).toBeUndefined();
      expect(style.minHeight).toBe(64);
      expect(style.paddingHorizontal).toBeGreaterThan(0);
      expect(style.paddingVertical).toBeGreaterThan(0);
    }
    for (const t of r.root.findAllByType(Text)) {
      expect(StyleSheet.flatten(t.props.style).textAlign).toBe('center');
    }
  });

  it('no Button call site overrides height with a fixed number', () => {
    const offenders: string[] = [];
    for (const file of [...tsxFiles(path.join(SRC, 'app')), ...tsxFiles(path.join(SRC, 'components'))]) {
      const rel = path.relative(SRC, file).replace(/\\/g, '/');
      const src = fs.readFileSync(file, 'utf8');
      for (const match of src.matchAll(/<Button\b[^>]*style=\{\{[^}]*\bheight\s*:/g)) {
        offenders.push(`${rel}: ${match[0].slice(0, 80)}`);
      }
    }
    // Fix: use minHeight + paddingVertical instead of fixed height on Button style overrides.
    expect(offenders).toEqual([]);
  });
});
