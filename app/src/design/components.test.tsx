import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { displayMeasured } from '@/format/confidence';
import { formatSpeed } from '@/format/units';

import { ConfidenceValue } from './components/ConfidenceValue';
import { HoldButton } from './components/HoldButton';
import { Segmented } from './components/Layout';

describe('HoldButton', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('completes only after the full hold', async () => {
    const done = jest.fn();
    await render(<HoldButton label="Hold to stop" durationMs={1500} onComplete={done} testID="hold" />);
    await fireEvent(screen.getByTestId('hold'), 'pressIn');
    await act(async () => {
      jest.advanceTimersByTime(1400);
    });
    expect(done).not.toHaveBeenCalled();
    await act(async () => {
      jest.advanceTimersByTime(150);
    });
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('cancels when released early, and does nothing when disabled', async () => {
    const done = jest.fn();
    await render(<HoldButton label="Hold" durationMs={800} onComplete={done} testID="hold" />);
    await fireEvent(screen.getByTestId('hold'), 'pressIn');
    await act(async () => {
      jest.advanceTimersByTime(500);
    });
    await fireEvent(screen.getByTestId('hold'), 'pressOut');
    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    expect(done).not.toHaveBeenCalled();

    await render(<HoldButton label="Hold" durationMs={800} onComplete={done} disabled testID="hold2" />);
    await fireEvent(screen.getByTestId('hold2'), 'pressIn');
    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    expect(done).not.toHaveBeenCalled();
  });

  it('stays usable with TalkBack via the activate action', async () => {
    const done = jest.fn();
    await render(<HoldButton label="Hold to start" durationMs={600} onComplete={done} testID="hold" />);
    await fireEvent(screen.getByTestId('hold'), 'accessibilityAction', { nativeEvent: { actionName: 'activate' } });
    expect(done).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('Hold to start')).toBeTruthy();
  });
});

describe('ConfidenceValue', () => {
  it('shows ≈ for medium, a chip for low and the reason for null', async () => {
    const kmh = (v: number) => formatSpeed(v, 'metric');
    await render(
      <SafeAreaProvider>
        <ConfidenceValue label="Avg" display={displayMeasured('Avg', { value: 17.88, confidence: 'medium', sd: 0.6 }, kmh)} />
        <ConfidenceValue label="Max" display={displayMeasured('Max', { value: 20, confidence: 'low', sd: 3 }, kmh)} />
        <ConfidenceValue label="Dist" display={displayMeasured('Dist', { value: null, confidence: null, sd: null }, kmh, { nullReason: 'no GPS fix' })} />
      </SafeAreaProvider>,
    );
    expect(screen.getByText('≈64')).toBeTruthy();
    expect(screen.getByText('○ rough estimate')).toBeTruthy();
    expect(screen.getByText('no GPS fix')).toBeTruthy();
    expect(screen.getByLabelText('Avg 64 kilometres per hour, medium confidence')).toBeTruthy();
  });
});

describe('Segmented', () => {
  it('reports the chosen option and marks it selected', async () => {
    const onChange = jest.fn();
    await render(
      <Segmented
        options={[
          { value: 'a', label: 'Alpha' },
          { value: 'b', label: 'Beta' },
        ]}
        value="a"
        onChange={onChange}
        testID="seg"
      />,
    );
    await fireEvent.press(screen.getByTestId('seg-b'));
    expect(onChange).toHaveBeenCalledWith('b');
    expect(screen.getByTestId('seg-a').props.accessibilityState).toMatchObject({ selected: true });
  });
});
