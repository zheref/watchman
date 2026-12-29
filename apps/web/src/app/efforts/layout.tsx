import { SelectionMenu } from '@/components/metro/SelectionMenu';

/**
 * The custom text-selection menu belongs to the live Efforts tab only. Start and the four snapshot
 * drill-downs keep the browser's native selection, context menu and Select All, exactly as before
 * the tab existed, so the menu and its key handlers are mounted here rather than in the root layout.
 * The menu's surface stays the last element of the tab, which Select All relies on.
 */
export default function EffortsLayout({ children }: LayoutProps<'/efforts'>) {
  return (
    <>
      {children}
      <SelectionMenu />
    </>
  );
}
