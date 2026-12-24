import { describe, expect, mock, test } from "bun:test";
import { fireEvent, screen } from "@testing-library/react";
import { renderApp } from "../../../test/render";
import { Checkbox, Radio } from "./checkbox";
import { Input } from "./input";
import { NativeSelect } from "./native-select";
import { Textarea } from "./textarea";

describe("form controls", () => {
  test("Checkbox stays a native checkbox with the usual onChange", () => {
    const onChange = mock((checked: boolean) => checked);
    renderApp(
      <label>
        <Checkbox className="size-6" onChange={(event) => onChange(event.target.checked)} />
        Remind me
      </label>,
    );
    const box = screen.getByRole("checkbox", { name: "Remind me" });
    expect(box).toHaveAttribute("type", "checkbox");
    expect(box.className).toContain("size-6");
    expect(box.className).toContain("accent-accent");
    fireEvent.click(box);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  test("radios with one name form a group", () => {
    renderApp(
      <fieldset>
        <legend>Plan</legend>
        <Radio name="plan" aria-label="Monthly" defaultChecked />
        <Radio name="plan" aria-label="Yearly" />
      </fieldset>,
    );
    fireEvent.click(screen.getByRole("radio", { name: "Yearly" }));
    expect(screen.getByRole("radio", { name: "Yearly" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Monthly" })).not.toBeChecked();
  });

  test("text controls keep the 44px target and let callers adjust them", () => {
    renderApp(
      <>
        <Input aria-label="Name" className="w-36" />
        <Textarea aria-label="Notes" className="min-h-24" />
      </>,
    );
    const input = screen.getByRole("textbox", { name: "Name" });
    expect(input.className).toContain("min-h-11");
    expect(input.className).toContain("w-36");
    expect(input.className).not.toContain("w-full");
    expect(screen.getByRole("textbox", { name: "Notes" }).className).toContain("min-h-24");
  });

  test("NativeSelect is the platform select, with margins on its wrapper", () => {
    const onChange = mock((value: string) => value);
    renderApp(
      <NativeSelect
        aria-label="Kind"
        wrapperClassName="mt-2"
        defaultValue="a"
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="a">A</option>
        <option value="b">B</option>
      </NativeSelect>,
    );
    const select = screen.getByRole("combobox", { name: "Kind" });
    expect(select.parentElement?.className).toContain("mt-2");
    fireEvent.change(select, { target: { value: "b" } });
    expect(onChange).toHaveBeenCalledWith("b");
  });
});
