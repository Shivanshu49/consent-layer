import type { ButtonHTMLAttributes, ReactNode } from "react";
import styles from "./Button.module.css";

export type Variant = "primary" | "secondary" | "danger" | "quiet";

/** The classes of a button, for a link that looks like one. */
export function buttonClass(variant: Variant, block = false): string {
  return [styles.button, styles[variant], block ? styles.block : ""].join(" ");
}

type Props = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "disabled"> & {
  variant?: Variant;
  /** Full width of its column. */
  block?: boolean;
  /** Waiting on the API or the passkey: clicks are ignored, focus stays, the label says so. */
  pending?: boolean;
  pendingLabel?: string;
  /** An inline SVG (aria-hidden), shown in every state next to the label. */
  icon?: ReactNode;
};

/**
 * A button at least 48 px high. While pending it is `aria-disabled` and `aria-busy`, never
 * `disabled`: a disabled button drops keyboard focus, and the person would lose their place.
 */
export function Button({
  variant = "primary",
  block = false,
  pending = false,
  pendingLabel,
  icon,
  type = "button",
  className,
  onClick,
  children,
  ...rest
}: Props) {
  return (
    <button
      {...rest}
      type={type}
      className={`${buttonClass(variant, block)} ${className ?? ""}`}
      aria-disabled={pending || undefined}
      aria-busy={pending || undefined}
      onClick={(event) => {
        if (pending) event.preventDefault();
        else onClick?.(event);
      }}
    >
      {icon}
      {pending && pendingLabel ? pendingLabel : children}
    </button>
  );
}
