import { afterEach, describe, it, expect, vi } from 'vitest';
import { createRef, useState, type ReactElement, type RefObject } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { DropdownMenu, DropdownMenuItem, DropdownMenuSeparator } from '../DropdownMenu';
import Modal from '../Modal';

/** A checkbox item, a separator, a disabled item, then two actions; Action opens a dialog. */
function TestMenu({
  onAction = () => {},
  buttonRef,
}: {
  onAction?: () => void;
  buttonRef?: RefObject<HTMLButtonElement | null>;
}) {
  const [isOn, setIsOn] = useState(false);
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  return (
    <div>
      <p>Outside</p>
      <DropdownMenu label="Test menu" icon="⋯" buttonRef={buttonRef}>
        <DropdownMenuItem checked={isOn} onSelect={() => setIsOn(prev => !prev)}>
          Toggle
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem icon="🗑️" destructive disabled onSelect={() => {}}>
          Disabled
        </DropdownMenuItem>
        <DropdownMenuItem
          icon="🏠"
          onSelect={() => {
            onAction();
            setIsDialogOpen(true);
          }}
        >
          Action
        </DropdownMenuItem>
        <DropdownMenuItem icon="📝" onSelect={() => {}}>
          Rename
        </DropdownMenuItem>
      </DropdownMenu>
      <Modal isOpen={isDialogOpen} onClose={() => setIsDialogOpen(false)} ariaLabel="Dialog">
        <p>Dialog body</p>
      </Modal>
    </div>
  );
}

const trigger = () => screen.getByRole('button', { name: 'Test menu' });
const menu = () => screen.queryByRole('menu', { name: 'Test menu' });
const pressEscape = () =>
  act(() => {
    fireEvent.keyDown(document, { key: 'Escape' });
  });

describe('DropdownMenu', () => {
  it('opens from its trigger, keeps open for toggles, and closes on an action, Escape or a press outside', () => {
    const onAction = vi.fn();
    const buttonRef = createRef<HTMLButtonElement>();
    render(<TestMenu onAction={onAction} buttonRef={buttonRef} />);
    const button = trigger();
    expect(buttonRef.current, "the caller's ref").toBe(button);
    expect(button).toHaveAttribute('aria-haspopup', 'menu');
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(menu()).toBeNull();

    fireEvent.click(button);
    expect.soft(button, 'open').toHaveAttribute('aria-expanded', 'true');
    expect.soft(menu(), 'open').toBeInTheDocument();
    expect.soft(screen.getByRole('separator')).toBeInTheDocument();
    fireEvent.click(button);
    expect.soft(menu(), 'trigger again').toBeNull();

    fireEvent.click(button);
    const toggle = () => screen.getByRole('menuitemcheckbox', { name: 'Toggle' });
    expect.soft(toggle()).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(toggle());
    expect.soft(menu(), 'after a toggle').toBeInTheDocument();
    expect.soft(toggle()).toHaveAttribute('aria-checked', 'true');
    expect.soft(toggle()).toHaveTextContent('✓');

    const disabled = screen.getByRole('menuitem', { name: 'Disabled' });
    expect.soft(disabled).toBeDisabled();
    fireEvent.click(disabled);
    expect.soft(menu(), 'after a disabled item').toBeInTheDocument();

    fireEvent.mouseDown(menu()!);
    expect.soft(menu(), 'after a press inside').toBeInTheDocument();
    fireEvent.mouseDown(screen.getByText('Outside'));
    expect.soft(menu(), 'after a press outside').toBeNull();

    fireEvent.click(button);
    screen.getByRole('menuitem', { name: 'Rename' }).focus();
    pressEscape();
    expect.soft(menu(), 'after Escape').toBeNull();
    expect.soft(button, 'focus after Escape').toHaveFocus();

    // The focused item unmounts with the panel; focus goes to the trigger
    // first, so the dialog the action opens hands it back there
    fireEvent.click(button);
    const action = screen.getByRole('menuitem', { name: 'Action' });
    action.focus();
    fireEvent.click(action);
    expect.soft(onAction, 'action runs').toHaveBeenCalledTimes(1);
    expect.soft(menu(), 'after an action').toBeNull();
    expect.soft(screen.getByRole('dialog', { name: 'Dialog' }), 'dialog').toHaveFocus();
    pressEscape();
    expect.soft(screen.queryByRole('dialog'), 'dialog closed').toBeNull();
    expect.soft(button, 'focus after the dialog').toHaveFocus();
  });

  it('moves focus between the enabled items: arrows wrap, Home and End jump, other keys do nothing', () => {
    render(
      <>
        <TestMenu />
        <DropdownMenu label="Empty menu" icon="⋯">
          <DropdownMenuItem disabled onSelect={() => {}}>
            Nothing here
          </DropdownMenuItem>
        </DropdownMenu>
      </>
    );
    fireEvent.click(trigger());
    const panel = menu()!;
    const enabled = ['Toggle', 'Action', 'Rename'];
    const items = [
      screen.getByRole('menuitemcheckbox', { name: 'Toggle' }),
      screen.getByRole('menuitem', { name: 'Action' }),
      screen.getByRole('menuitem', { name: 'Rename' }),
    ];
    const last = enabled.length - 1;
    /** -1: the panel itself has focus, as right after it opens */
    const expectedFocus = (from: number, key: string) => {
      if (key === 'Home') return 0;
      if (key === 'End') return last;
      if (key === 'ArrowDown') return from === last ? 0 : from + 1;
      if (key === 'ArrowUp') return from === -1 || from === 0 ? last : from - 1;
      return from;
    };
    const focusName = () => {
      const index = items.indexOf(document.activeElement as HTMLElement);
      return index >= 0 ? enabled[index] : document.activeElement === panel ? 'panel' : 'elsewhere';
    };

    expect(panel, 'focus on open').toHaveFocus();
    for (let from = -1; from <= last; from++) {
      for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End', 'Tab', 'a']) {
        (from === -1 ? panel : items[from]).focus();
        fireEvent.keyDown(panel, { key });
        const to = expectedFocus(from, key);
        expect
          .soft(focusName(), `${from === -1 ? 'panel' : enabled[from]} + ${key}`)
          .toBe(to === -1 ? 'panel' : enabled[to]);
      }
    }

    fireEvent.click(screen.getByRole('button', { name: 'Empty menu' }));
    const emptyPanel = screen.getByRole('menu', { name: 'Empty menu' });
    fireEvent.keyDown(emptyPanel, { key: 'ArrowDown' });
    expect(emptyPanel, 'ArrowDown with every item disabled').toHaveFocus();
  });

  describe('placement', () => {
    const PANEL_HEIGHT = 125;
    /** The panel's mt-1 / mb-1 */
    const PANEL_GAP = 4;
    const TRIGGER_HEIGHT = 44;

    afterEach(() => {
      vi.restoreAllMocks();
    });

    type Clip = { top: number; bottom: number };
    const layouts: Array<{ label: string; viewportHeight: number; clips: Clip[] }> = [
      { label: 'a 700px window', viewportHeight: 700, clips: [] },
      { label: 'a 160px window', viewportHeight: 160, clips: [] },
      {
        label: 'a scrolling list at 100–400',
        viewportHeight: 700,
        clips: [{ top: 100, bottom: 400 }],
      },
      {
        label: 'a list at 50–300 in a pane that starts above the window',
        viewportHeight: 700,
        clips: [
          { top: -200, bottom: 600 },
          { top: 50, bottom: 300 },
        ],
      },
    ];

    it('opens downward unless the room below, inside every scrolling ancestor, is short and the room above is larger', () => {
      // jsdom has no layout: the placement reads only overflowY, and the clip wrappers scroll
      vi.spyOn(window, 'getComputedStyle').mockImplementation(
        element =>
          ({
            overflowY:
              element instanceof HTMLElement && element.dataset.clip !== undefined
                ? 'auto'
                : 'visible',
          }) as CSSStyleDeclaration
      );
      vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(PANEL_HEIGHT);

      for (const { label, viewportHeight, clips } of layouts) {
        vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(viewportHeight);
        const view = render(
          clips.reduceRight<ReactElement>(
            (inner, _clip, depth) => (
              <div data-clip="" data-testid={`clip-${depth}`}>
                {inner}
              </div>
            ),
            <TestMenu />
          )
        );
        clips.forEach((clip, depth) =>
          vi
            .spyOn(screen.getByTestId(`clip-${depth}`), 'getBoundingClientRect')
            .mockReturnValue(new DOMRect(0, clip.top, 300, clip.bottom - clip.top))
        );
        // By its title: a role query would read the stubbed styles
        const button = screen.getByTitle('Test menu');
        let triggerTop = 0;
        vi.spyOn(button, 'getBoundingClientRect').mockImplementation(
          () => new DOMRect(0, triggerTop, 44, TRIGGER_HEIGHT)
        );

        // Where the panel can show: the window cut by each clipping ancestor
        const visibleTop = Math.max(0, ...clips.map(clip => clip.top));
        const visibleBottom = Math.min(viewportHeight, ...clips.map(clip => clip.bottom));
        const expectedSide = (top: number) => {
          const roomBelow = visibleBottom - (top + TRIGGER_HEIGHT);
          const roomAbove = top - visibleTop;
          const fitsBelow = roomBelow >= PANEL_GAP + PANEL_HEIGHT;
          return !fitsBelow && roomAbove > roomBelow ? 'top' : 'bottom';
        };
        // Both ends, either side of where the panel stops fitting below, and
        // either side of where the room above overtakes the room below
        const lastFit = visibleBottom - TRIGGER_HEIGHT - PANEL_GAP - PANEL_HEIGHT;
        const balance = Math.floor((visibleTop + visibleBottom - TRIGGER_HEIGHT) / 2);
        const triggerTops = new Set(
          [
            visibleTop,
            lastFit,
            lastFit + 1,
            balance,
            balance + 1,
            visibleBottom - TRIGGER_HEIGHT,
          ].filter(top => top >= visibleTop && top <= visibleBottom - TRIGGER_HEIGHT)
        );

        for (const top of triggerTops) {
          triggerTop = top;
          fireEvent.click(button);
          const panel = button.parentElement!.querySelector<HTMLElement>('[role="menu"]')!;
          expect.soft(panel.dataset.side, `${label}, trigger at ${top}`).toBe(expectedSide(top));
          fireEvent.click(button);
        }
        view.unmount();
      }
    });
  });
});
