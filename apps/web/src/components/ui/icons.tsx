import type { ComponentType, SVGProps } from 'react';
import type { IconProps as PhosphorIconProps, IconWeight } from '@phosphor-icons/react/dist/lib/types';
import { Archive } from '@phosphor-icons/react/dist/csr/Archive';
import { ArrowBendUpLeft } from '@phosphor-icons/react/dist/csr/ArrowBendUpLeft';
import { ArrowLeft } from '@phosphor-icons/react/dist/csr/ArrowLeft';
import { ArrowRight } from '@phosphor-icons/react/dist/csr/ArrowRight';
import { ArrowsLeftRight } from '@phosphor-icons/react/dist/csr/ArrowsLeftRight';
import { ArrowUp } from '@phosphor-icons/react/dist/csr/ArrowUp';
import { ArrowsClockwise } from '@phosphor-icons/react/dist/csr/ArrowsClockwise';
import { At } from '@phosphor-icons/react/dist/csr/At';
import { Brain } from '@phosphor-icons/react/dist/csr/Brain';
import { Bug } from '@phosphor-icons/react/dist/csr/Bug';
import { Camera } from '@phosphor-icons/react/dist/csr/Camera';
import { CaretDown } from '@phosphor-icons/react/dist/csr/CaretDown';
import { CaretLeft } from '@phosphor-icons/react/dist/csr/CaretLeft';
import { CaretRight } from '@phosphor-icons/react/dist/csr/CaretRight';
import { CaretUp } from '@phosphor-icons/react/dist/csr/CaretUp';
import { ChatTeardropDots } from '@phosphor-icons/react/dist/csr/ChatTeardropDots';
import { Check } from '@phosphor-icons/react/dist/csr/Check';
import { CheckCircle } from '@phosphor-icons/react/dist/csr/CheckCircle';
import { Clock } from '@phosphor-icons/react/dist/csr/Clock';
import { ClockCounterClockwise } from '@phosphor-icons/react/dist/csr/ClockCounterClockwise';
import { Code } from '@phosphor-icons/react/dist/csr/Code';
import { Command } from '@phosphor-icons/react/dist/csr/Command';
import { Copy } from '@phosphor-icons/react/dist/csr/Copy';
import { CornersIn } from '@phosphor-icons/react/dist/csr/CornersIn';
import { DeviceMobile } from '@phosphor-icons/react/dist/csr/DeviceMobile';
import { DotsThree } from '@phosphor-icons/react/dist/csr/DotsThree';
import { DownloadSimple } from '@phosphor-icons/react/dist/csr/DownloadSimple';
import { EyeSlash } from '@phosphor-icons/react/dist/csr/EyeSlash';
import { FileCode } from '@phosphor-icons/react/dist/csr/FileCode';
import { FileText } from '@phosphor-icons/react/dist/csr/FileText';
import { FlowerLotus } from '@phosphor-icons/react/dist/csr/FlowerLotus';
import { FolderSimple } from '@phosphor-icons/react/dist/csr/FolderSimple';
import { FunnelSimple } from '@phosphor-icons/react/dist/csr/FunnelSimple';
import { GearSix } from '@phosphor-icons/react/dist/csr/GearSix';
import { GitBranch } from '@phosphor-icons/react/dist/csr/GitBranch';
import { GitDiff } from '@phosphor-icons/react/dist/csr/GitDiff';
import { GitFork } from '@phosphor-icons/react/dist/csr/GitFork';
import { GlobeHemisphereWest } from '@phosphor-icons/react/dist/csr/GlobeHemisphereWest';
import { HardDrives } from '@phosphor-icons/react/dist/csr/HardDrives';
import { Images } from '@phosphor-icons/react/dist/csr/Images';
import { Info } from '@phosphor-icons/react/dist/csr/Info';
import { Key } from '@phosphor-icons/react/dist/csr/Key';
import { Lightning } from '@phosphor-icons/react/dist/csr/Lightning';
import { List } from '@phosphor-icons/react/dist/csr/List';
import { ListChecks } from '@phosphor-icons/react/dist/csr/ListChecks';
import { ListPlus } from '@phosphor-icons/react/dist/csr/ListPlus';
import { Lock } from '@phosphor-icons/react/dist/csr/Lock';
import { LockOpen } from '@phosphor-icons/react/dist/csr/LockOpen';
import { MagnifyingGlass } from '@phosphor-icons/react/dist/csr/MagnifyingGlass';
import { Microphone } from '@phosphor-icons/react/dist/csr/Microphone';
import { MoonStars } from '@phosphor-icons/react/dist/csr/MoonStars';
import { NotePencil } from '@phosphor-icons/react/dist/csr/NotePencil';
import { Paperclip } from '@phosphor-icons/react/dist/csr/Paperclip';
import { PenNib } from '@phosphor-icons/react/dist/csr/PenNib';
import { PencilSimple } from '@phosphor-icons/react/dist/csr/PencilSimple';
import { Play } from '@phosphor-icons/react/dist/csr/Play';
import { Plus } from '@phosphor-icons/react/dist/csr/Plus';
import { Pulse } from '@phosphor-icons/react/dist/csr/Pulse';
import { PushPin } from '@phosphor-icons/react/dist/csr/PushPin';
import { Quotes } from '@phosphor-icons/react/dist/csr/Quotes';
import { Shield } from '@phosphor-icons/react/dist/csr/Shield';
import { ShieldWarning } from '@phosphor-icons/react/dist/csr/ShieldWarning';
import { SidebarSimple } from '@phosphor-icons/react/dist/csr/SidebarSimple';
import { SignOut } from '@phosphor-icons/react/dist/csr/SignOut';
import { SlidersHorizontal } from '@phosphor-icons/react/dist/csr/SlidersHorizontal';
import { Sparkle } from '@phosphor-icons/react/dist/csr/Sparkle';
import { SquareSplitHorizontal } from '@phosphor-icons/react/dist/csr/SquareSplitHorizontal';
import { SquaresFour } from '@phosphor-icons/react/dist/csr/SquaresFour';
import { Stack } from '@phosphor-icons/react/dist/csr/Stack';
import { Stop } from '@phosphor-icons/react/dist/csr/Stop';
import { Sun } from '@phosphor-icons/react/dist/csr/Sun';
import { Swatches } from '@phosphor-icons/react/dist/csr/Swatches';
import { Target } from '@phosphor-icons/react/dist/csr/Target';
import { TerminalWindow } from '@phosphor-icons/react/dist/csr/TerminalWindow';
import { TextAlignLeft } from '@phosphor-icons/react/dist/csr/TextAlignLeft';
import { Trash } from '@phosphor-icons/react/dist/csr/Trash';
import { TreeStructure } from '@phosphor-icons/react/dist/csr/TreeStructure';
import { UploadSimple } from '@phosphor-icons/react/dist/csr/UploadSimple';
import { WarningCircle } from '@phosphor-icons/react/dist/csr/WarningCircle';
import { WifiSlash } from '@phosphor-icons/react/dist/csr/WifiSlash';
import { X } from '@phosphor-icons/react/dist/csr/X';

type IconProps = SVGProps<SVGSVGElement> & {
  size?: number;
  weight?: IconWeight;
};

/**
 * Optical size compensation: Phosphor's 256×256 grid includes generous 12.5% optical padding,
 * so legacy 12–14px call sites scale gently upward (~+1.5–2px) to stay crisp, balanced, and readable.
 */
function opticalSize(size: number): number {
  if (size <= 11) return size + 1;
  if (size <= 15) return size + 2;
  if (size <= 18) return size + 1;
  return size;
}

function makePhosphor(
  Comp: ComponentType<PhosphorIconProps>,
  defaultWeight: IconWeight = 'duotone',
  defaultSize = 16,
  extraStyle?: SVGProps<SVGSVGElement>['style'],
) {
  return function PhosphorWrapped({
    size = defaultSize,
    weight = defaultWeight,
    className,
    style,
    ...rest
  }: IconProps) {
    return (
      <Comp
        size={opticalSize(size)}
        weight={weight}
        aria-hidden="true"
        className={className ? `cc-icon ${className}` : 'cc-icon'}
        style={extraStyle ? { ...extraStyle, ...style } : style}
        {...(rest as PhosphorIconProps)}
      />
    );
  };
}

/* ── Core Workbench & System Icons (Phosphor Duotone Craft) ── */

export const KeyIcon = makePhosphor(Key, 'duotone');
export const ShieldIcon = makePhosphor(Shield, 'duotone');
export const TerminalIcon = makePhosphor(TerminalWindow, 'duotone');
export const SettingsIcon = makePhosphor(GearSix, 'duotone');
export const ServerIcon = makePhosphor(HardDrives, 'duotone');
export const SunIcon = makePhosphor(Sun, 'duotone');
export const MoonIcon = makePhosphor(MoonStars, 'duotone');
export const CopyIcon = makePhosphor(Copy, 'duotone');
export const LogoutIcon = makePhosphor(SignOut, 'duotone');
export const PhoneIcon = makePhosphor(DeviceMobile, 'duotone');
export const RefreshIcon = makePhosphor(ArrowsClockwise, 'bold');
export const BrainIcon = makePhosphor(Brain, 'duotone');
export const FileTextIcon = makePhosphor(FileText, 'duotone');
export const FileCodeIcon = makePhosphor(FileCode, 'duotone');
export const FilePenIcon = makePhosphor(PenNib, 'duotone');
export const ImageIcon = makePhosphor(Images, 'duotone');
export const FolderIcon = makePhosphor(FolderSimple, 'duotone');
export const PaperclipIcon = makePhosphor(Paperclip, 'regular');
export const SearchIcon = makePhosphor(MagnifyingGlass, 'bold');
export const GlobeIcon = makePhosphor(GlobeHemisphereWest, 'duotone');
export const LayersIcon = makePhosphor(Stack, 'duotone');
export const CheckIcon = makePhosphor(Check, 'bold');
export const AlertCircleIcon = makePhosphor(WarningCircle, 'duotone');
export const ReplyIcon = makePhosphor(ArrowBendUpLeft, 'bold');
export const RewindIcon = makePhosphor(ClockCounterClockwise, 'duotone');
export const GitForkIcon = makePhosphor(GitFork, 'duotone');
export const SwapIcon = makePhosphor(ArrowsLeftRight, 'regular');
export const ArrowUpIcon = makePhosphor(ArrowUp, 'bold');
export const WrapTextIcon = makePhosphor(TextAlignLeft, 'duotone');
export const PlayIcon = makePhosphor(Play, 'duotone');
export const ChevronRightIcon = makePhosphor(CaretRight, 'bold');
export const ZapIcon = makePhosphor(Lightning, 'duotone');
export const SidebarIcon = makePhosphor(SidebarSimple, 'duotone');
export const PanelRightIcon = makePhosphor(SidebarSimple, 'duotone', 16, {
  transform: 'scaleX(-1)',
});

export function PinIcon({
  filled,
  size = 16,
  className,
  ...props
}: IconProps & { filled?: boolean }) {
  return (
    <PushPin
      size={opticalSize(size)}
      weight={filled ? 'fill' : 'duotone'}
      aria-hidden="true"
      className={className ? `cc-icon ${className}` : 'cc-icon'}
      {...(props as PhosphorIconProps)}
    />
  );
}

export const ClockIcon = makePhosphor(Clock, 'duotone');
export const EditPenIcon = makePhosphor(PencilSimple, 'duotone');
export const MicIcon = makePhosphor(Microphone, 'duotone');
export const ColumnsIcon = makePhosphor(SquareSplitHorizontal, 'duotone');
export const MoreHorizontalIcon = makePhosphor(DotsThree, 'bold');
export const ArchiveIcon = makePhosphor(Archive, 'duotone');
export const CommandIcon = makePhosphor(Command, 'regular');
export const PlusIcon = makePhosphor(Plus, 'bold');
export const CloseIcon = makePhosphor(X, 'bold');
export const ChevronDownIcon = makePhosphor(CaretDown, 'bold');
export const CodeBracketsIcon = makePhosphor(Code, 'bold');
export const KanbanIcon = makePhosphor(SquaresFour, 'duotone');
export const WorkflowIcon = makePhosphor(TreeStructure, 'duotone');
export const SlidersIcon = makePhosphor(SlidersHorizontal, 'duotone');
export const ContrastIcon = makePhosphor(Swatches, 'duotone');
export const InfoIcon = makePhosphor(Info, 'duotone');
export const LockIcon = makePhosphor(Lock, 'duotone');
export const UnlockIcon = makePhosphor(LockOpen, 'duotone');

/* ── Unified Cross-Device Icon-First Glyphs ── */

export const MenuIcon = makePhosphor(List, 'bold');
export const NewChatIcon = makePhosphor(NotePencil, 'duotone');
export const ArrowLeftIcon = makePhosphor(ArrowLeft, 'bold');
export const ArrowRightIcon = makePhosphor(ArrowRight, 'bold');
export const ChevronLeftIcon = makePhosphor(CaretLeft, 'bold');
export const ChevronUpIcon = makePhosphor(CaretUp, 'bold');
export const StopSquareIcon = makePhosphor(Stop, 'fill', 14);
export const QueueAddIcon = makePhosphor(ListPlus, 'duotone');
export const CompressIcon = makePhosphor(CornersIn, 'bold');
export const WifiOffIcon = makePhosphor(WifiSlash, 'duotone');
export const ShieldAlertIcon = makePhosphor(ShieldWarning, 'duotone');
export const QuoteIcon = makePhosphor(Quotes, 'duotone');
export const EyeOffIcon = makePhosphor(EyeSlash, 'duotone');
export const LotusIcon = makePhosphor(FlowerLotus, 'duotone');
export const DiffIcon = makePhosphor(GitDiff, 'duotone');
export const ActivityIcon = makePhosphor(Pulse, 'duotone');
export const GitBranchIcon = makePhosphor(GitBranch, 'duotone');
export const TargetIcon = makePhosphor(Target, 'regular');
export const PlanChecksIcon = makePhosphor(ListChecks, 'duotone');
export const AtSignIcon = makePhosphor(At, 'bold');
export const DownloadIcon = makePhosphor(DownloadSimple, 'duotone');
export const FilterFunnelIcon = makePhosphor(FunnelSimple, 'bold');
export const CheckCircleIcon = makePhosphor(CheckCircle, 'duotone');
export const FeedbackIcon = makePhosphor(ChatTeardropDots, 'duotone');
export const BugIcon = makePhosphor(Bug, 'duotone');
export const SparkleIcon = makePhosphor(Sparkle, 'duotone');
export const CameraIcon = makePhosphor(Camera, 'duotone');
export const UploadIcon = makePhosphor(UploadSimple, 'duotone');
export const TrashIcon = makePhosphor(Trash, 'duotone');

/** Duotone keycap slash icon matching Phosphor's 256×256 visual weight */
export function SlashBoxIcon({ size = 16, className, ...props }: IconProps) {
  const s = opticalSize(size);
  return (
    <svg
      width={s}
      height={s}
      viewBox="0 0 256 256"
      fill="none"
      aria-hidden="true"
      className={className ? `cc-icon ${className}` : 'cc-icon'}
      {...props}
    >
      <rect x="36" y="36" width="184" height="184" rx="34" fill="currentColor" opacity="0.18" />
      <rect
        x="36"
        y="36"
        width="184"
        height="184"
        rx="34"
        stroke="currentColor"
        strokeWidth="16"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <line
        x1="154"
        y1="82"
        x2="102"
        y2="174"
        stroke="currentColor"
        strokeWidth="18"
        strokeLinecap="round"
      />
    </svg>
  );
}

/* ── Bespoke Brand & Theme Seals ── */

export function PrecisionBrandIcon({ size = 14, className, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={className ? `cc-icon ${className}` : 'cc-icon'}
      {...props}
    >
      <path
        d="M6.5 3H3.25V13H6.5M9.5 3H12.75V13H9.5"
        stroke="currentColor"
        strokeWidth={1.85}
        strokeLinecap="square"
      />
      <rect x="7" y="7" width="2" height="2" fill="currentColor" />
    </svg>
  );
}

/** Eight-spoked Dharma Wheel lotus emblem (八辐法轮印) for Classic Dharma Light mode */
export function DharmaWheelSealIcon({ size = 14, className, ...props }: IconProps) {
  const s = opticalSize(size);
  return (
    <svg
      width={s}
      height={s}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.55}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-icon="dharma-wheel-seal"
      className={className ? `cc-icon ${className}` : 'cc-icon'}
      {...props}
    >
      <circle cx="12" cy="12" r="7.4" fill="currentColor" fillOpacity="0.14" />
      <circle cx="12" cy="12" r="2.2" />
      <line x1="12" y1="2.4" x2="12" y2="9.8" />
      <line x1="12" y1="14.2" x2="12" y2="21.6" />
      <line x1="2.4" y1="12" x2="9.8" y2="12" />
      <line x1="14.2" y1="12" x2="21.6" y2="12" />
      <line x1="5.2" y1="5.2" x2="10.4" y2="10.4" />
      <line x1="13.6" y1="13.6" x2="18.8" y2="18.8" />
      <line x1="18.8" y1="5.2" x2="13.6" y2="10.4" />
      <line x1="10.4" y1="13.6" x2="5.2" y2="18.8" />
      <circle cx="12" cy="12" r="0.85" fill="currentColor" stroke="none" />
    </svg>
  );
}

/* ── High-Precision AI Harness Brand Marks (Solid Official-Grade Geometry) ── */

/** OpenAI / Codex interlocking 6-petal blossom mark */
export function CodexMarkIcon({ size = 14, className, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      className={className ? `cc-icon v5-harness-glyph ${className}` : 'cc-icon v5-harness-glyph'}
      {...props}
    >
      <path d="M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.795.795 0 0 0-.393.681zm1.097-2.365 2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5z" />
    </svg>
  );
}

/** Anthropic Claude authentic organic sunburst spark mark */
export function ClaudeMarkIcon({ size = 14, className, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      className={className ? `cc-icon v5-harness-glyph ${className}` : 'cc-icon v5-harness-glyph'}
      {...props}
    >
      <path d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 0 1-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z" />
    </svg>
  );
}

/** Factory Droid sleek precision geometric emblem (notched hex + diamond core) */
export function DroidMarkIcon({ size = 14, className, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className ? `cc-icon v5-harness-glyph ${className}` : 'cc-icon v5-harness-glyph'}
      {...props}
    >
      <path
        d="M12 2.2 20.4 7v10L12 21.8 3.6 17V7L12 2.2Z"
        fill="currentColor"
        fillOpacity="0.16"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinejoin="round"
      />
      <path d="M12 6.8 16.5 12 12 17.2 7.5 12 12 6.8Z" fill="currentColor" />
      <circle cx="12" cy="12" r="1.6" fill="var(--bg, #ffffff)" />
    </svg>
  );
}

/** Google Antigravity sleek ascending calligraphic arch + zenith spark */
export function AntigravityMarkIcon({ size = 14, className, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className ? `cc-icon v5-harness-glyph ${className}` : 'cc-icon v5-harness-glyph'}
      {...props}
    >
      <path
        d="M4.6 19.6C6.4 13.2 9.1 5.4 12 5.4c2.9 0 5.6 7.8 7.4 14.2"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
      <path
        d="M7.6 14.8c2.6-1.4 6.2-1.4 8.8 0"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        opacity="0.55"
      />
      <path
        d="M12 1.2l.85 2.15L15 4.2l-2.15.85L12 7.2l-.85-2.15L9 4.2l2.15-.85L12 1.2Z"
        fill="currentColor"
      />
    </svg>
  );
}

/** DeepSeek Harness (dsh) sleek geometric whale silhouette mark */
export function DshMarkIcon({ size = 14, className, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className ? `cc-icon v5-harness-glyph ${className}` : 'cc-icon v5-harness-glyph'}
      {...props}
    >
      <path
        d="M20.8 11.4c-.3-3.7-3.4-6.4-7.4-6.4-2.8 0-5.1 1.3-6.5 3.4-.9-.8-2.2-1.3-3.6-1.2.4 1.6 1.2 2.8 2.3 3.6-.1.4-.1.9-.1 1.4 0 4.3 3.4 7.4 8.2 7.4 4.2 0 7.4-3.1 7.1-8.2Z"
        fill="currentColor"
        fillOpacity="0.18"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinejoin="round"
      />
      <path
        d="M8.8 15.6c2.1 1.2 5.1 1.1 7.4-.5"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        opacity="0.7"
      />
      <circle cx="15.8" cy="10.4" r="1.35" fill="currentColor" />
    </svg>
  );
}

export function SignalBarsIcon({
  level = 2,
  size = 12,
  className,
}: {
  level?: 1 | 2 | 3;
  size?: number;
  className?: string;
}) {
  return (
    <span
      className={`v5-signal-bars level-${level}${className ? ` ${className}` : ''}`}
      style={{ height: size }}
      aria-hidden="true"
    >
      <span className="v5-sig-b1 active" />
      <span className={`v5-sig-b2 ${level >= 2 ? 'active' : ''}`} />
      <span className={`v5-sig-b3 ${level >= 3 ? 'active' : ''}`} />
    </span>
  );
}
