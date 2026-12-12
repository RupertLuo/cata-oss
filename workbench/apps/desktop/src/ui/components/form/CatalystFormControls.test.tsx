import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  createRef,
  useState,
} from "react";
import { afterEach, describe, expect, it } from "vitest";

import { CatalystCheckbox } from "./CatalystCheckbox";
import { CatalystField } from "./CatalystField";
import { CatalystInput } from "./CatalystInput";
import { CatalystNumberField } from "./CatalystNumberField";
import { CatalystRadioGroup } from "./CatalystRadioGroup";
import { CatalystSwitch } from "./CatalystSwitch";
import { CatalystTextarea } from "./CatalystTextarea";

afterEach(cleanup);

describe("Cata form controls", () => {
  it("associates a Field label, description, and controlled error with its Input", () => {
    render(
      <CatalystField.Root invalid>
        <CatalystField.Label>项目名称</CatalystField.Label>
        <CatalystInput defaultValue="" />
        <CatalystField.Description>显示在工作区中</CatalystField.Description>
        <CatalystField.Error match>项目名称不能为空</CatalystField.Error>
      </CatalystField.Root>,
    );

    const input = screen.getByRole("textbox", { name: "项目名称" });
    const description = screen.getByText("显示在工作区中");
    const error = screen.getByText("项目名称不能为空");
    expect(input.getAttribute("aria-describedby")?.split(" ")).toEqual(
      expect.arrayContaining([description.id, error.id]),
    );
    expect(input).toHaveAttribute("aria-invalid", "true");
  });

  it("updates a controlled string Input and forwards a Textarea ref", () => {
    const textareaRef = createRef<HTMLTextAreaElement>();
    function Example() {
      const [value, setValue] = useState("初始值");
      return (
        <>
          <CatalystInput
            aria-label="受控输入"
            onValueChange={setValue}
            value={value}
          />
          <CatalystTextarea aria-label="任务说明" ref={textareaRef} />
        </>
      );
    }
    render(<Example />);

    const input = screen.getByRole("textbox", { name: "受控输入" });
    fireEvent.change(input, { target: { value: "更新值" } });
    expect(input).toHaveValue("更新值");
    expect(textareaRef.current).toBe(screen.getByRole("textbox", { name: "任务说明" }));
  });

  it("keeps NumberField keyboard stepping within its bounds", () => {
    function Example() {
      const [value, setValue] = useState<number | null>(3);
      return (
        <CatalystNumberField.Root
          max={3}
          min={1}
          onValueChange={setValue}
          value={value}
        >
          <CatalystNumberField.Input aria-label="最大并发" />
        </CatalystNumberField.Root>
      );
    }
    render(<Example />);

    const input = screen.getByRole("textbox", { name: "最大并发" });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(input).toHaveValue("3");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input).toHaveValue("2");
  });

  it("exposes the Checkbox indeterminate state", () => {
    render(
      <label>
        <CatalystCheckbox.Root indeterminate>
          <CatalystCheckbox.Indicator />
        </CatalystCheckbox.Root>
        全选
      </label>,
    );

    expect(screen.getByRole("checkbox", { name: "全选" }))
      .toHaveAttribute("aria-checked", "mixed");
  });

  it("moves Radio selection with arrow keys", async () => {
    render(
      <CatalystRadioGroup.Root aria-label="主题" defaultValue="light">
        <label>
          <CatalystRadioGroup.Radio value="light">
            <CatalystRadioGroup.Indicator />
          </CatalystRadioGroup.Radio>
          浅色
        </label>
        <label>
          <CatalystRadioGroup.Radio value="dark">
            <CatalystRadioGroup.Indicator />
          </CatalystRadioGroup.Radio>
          深色
        </label>
      </CatalystRadioGroup.Root>,
    );

    const light = screen.getByRole("radio", { name: "浅色" });
    const dark = screen.getByRole("radio", { name: "深色" });
    light.focus();
    fireEvent.keyDown(light, { key: "ArrowRight" });
    await waitFor(() => {
      expect(dark).toHaveFocus();
      expect(dark).toBeChecked();
    });
  });

  it("toggles a controlled Switch with Space", () => {
    function Example() {
      const [checked, setChecked] = useState(false);
      return (
        <label>
          <CatalystSwitch.Root checked={checked} onCheckedChange={setChecked}>
            <CatalystSwitch.Thumb />
          </CatalystSwitch.Root>
          系统通知
        </label>
      );
    }
    render(<Example />);

    const control = screen.getByRole("switch", { name: "系统通知" });
    control.focus();
    fireEvent.keyDown(control, { key: " " });
    fireEvent.keyUp(control, { key: " " });
    expect(control).toBeChecked();
  });
});
