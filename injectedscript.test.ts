import { test, expect } from "nsh/test";
import { fieldOf, parsePageMessage } from "./src/injectedscript";

test("parsePageMessage keeps a JSON object and drops anything else a page can post", () => {
  const posted: Array<[string, unknown]> = [
    ['{"type":"mybro:hover","url":"https://a.example/"}', { type: "mybro:hover", url: "https://a.example/" }],
    ["null", null], ["5", null], ["true", null], ['"mybro:hover"', null], ["{", null], ["", null],
  ];
  expect(posted.map(([data]) => parsePageMessage(data))).toEqual(posted.map(([, message]) => message));
});

test("fieldOf reads a field of an object and nothing of any other value", () => {
  const link = { url: "https://a.example/" };
  expect(fieldOf(link, "url")).toBe("https://a.example/");
  const absent = [fieldOf(link, "text"), fieldOf("https://a.example/", "length"), fieldOf(null, "url"), fieldOf(undefined, "url")];
  expect(absent.map((value) => value === undefined)).toEqual([true, true, true, true]);
});
