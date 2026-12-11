import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, SelectHTMLAttributes, TextareaHTMLAttributes } from "react";

const cx = (...parts: (string | false | null | undefined)[]): string => parts.filter(Boolean).join(" ");
export { cx };

type Variant = "primary" | "secondary" | "ghost" | "danger";

const VARIANTS: Record<Variant, string> = {
  primary: "bg-ember text-anvil hover:bg-[#ff9c5a] active:bg-ember-deep font-semibold",
  secondary: "bg-iron-2 text-tin border border-seam hover:border-seam-2 hover:bg-[#2b323e]",
  ghost: "text-ash hover:text-tin hover:bg-iron-2",
  danger: "text-scale hover:bg-scale/10 border border-scale/30",
};

export const Button = ({
  variant = "secondary",
  icon,
  className,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; icon?: ReactNode }) => (
  <button
    type="button"
    className={cx(
      "inline-flex h-8 items-center gap-2 rounded-md px-3 text-[13px] transition-colors disabled:cursor-not-allowed disabled:opacity-45",
      VARIANTS[variant],
      className,
    )}
    {...rest}
  >
    {icon}
    {children}
  </button>
);

export const Field = ({ label, help, error, children }: { label: string; help?: ReactNode; error?: string | null; children: ReactNode }) => (
  <label className="block">
    <span className="mb-1.5 block text-[12px] font-medium text-ash">{label}</span>
    {children}
    {error ? <span className="mt-1 block text-[12px] text-scale">{error}</span> : help ? <span className="mt-1 block text-[12px] text-slag">{help}</span> : null}
  </label>
);

const control =
  "w-full rounded-md border border-seam bg-anvil px-2.5 text-[13px] text-tin placeholder:text-slag transition-colors hover:border-seam-2 focus:border-ember/70 focus:outline-none";

export const Input = ({ className, mono, invalid, ...rest }: InputHTMLAttributes<HTMLInputElement> & { mono?: boolean | undefined; invalid?: boolean | undefined }) => (
  <input className={cx(control, "h-8", mono && "font-mono text-[12px]", invalid && "border-scale/70", className)} {...rest} />
);

export const TextArea = ({ className, mono, invalid, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement> & { mono?: boolean | undefined; invalid?: boolean | undefined }) => (
  <textarea className={cx(control, "scroll-thin min-h-20 resize-y py-2", mono && "font-mono text-[12px] leading-relaxed", invalid && "border-scale/70", className)} spellCheck={false} {...rest} />
);

export const Select = ({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) => (
  <select className={cx(control, "h-8 cursor-pointer", className)} {...rest}>
    {children}
  </select>
);

export const Kbd = ({ children }: { children: ReactNode }) => (
  <kbd className="rounded border border-seam bg-anvil px-1 font-sans text-[10px] text-slag">{children}</kbd>
);
