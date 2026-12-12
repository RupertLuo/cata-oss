import { Button } from "@base-ui/react/button";
import {
  forwardRef,
  type Ref,
} from "react";

import "./CatalystActions.css";

export type CatalystButtonVariant =
  | "primary"
  | "secondary"
  | "ghost"
  | "icon";

export interface CatalystButtonProps extends Omit<Button.Props, "className"> {
  className?: string;
  variant?: CatalystButtonVariant;
}

const VARIANT_CLASS: Record<CatalystButtonVariant, string> = {
  primary: "primary-button",
  secondary: "secondary-button",
  ghost: "catalyst-ghost-button",
  icon: "icon-button",
};

export const CatalystButton = forwardRef<HTMLButtonElement, CatalystButtonProps>(
  function CatalystButton(
    {
      className,
      type = "button",
      variant = "ghost",
      ...props
    },
    ref,
  ) {
    const variantClass = VARIANT_CLASS[variant];
    return (
      <Button
        {...props}
        className={`${variantClass}${className ? ` ${className}` : ""}`}
        data-catalyst-button=""
        data-variant={variant}
        ref={ref as Ref<HTMLElement>}
        type={type}
      />
    );
  },
);
