import { describe, expect, it } from "vitest";
import { httpUrl } from "../browser.js";
import { redactError, redactInvalidUrl, redactUrl } from "../url.js";

describe("redactUrl", () => {
  it.each(["token", "key", "api_key", "apikey", "auth", "secret", "password", "passwd", "session", "sid", "code", "access_token", "jwt", "API-Key", "refreshToken", "client_secret", "%74oken"])(
    "hides the value of %s", (name) => {
      expect(redactUrl(`/a?tab=1&${name}=s3cr3t&x=2`)).toBe(`/a?tab=1&${name}=REDACTED&x=2`);
      expect(redactUrl(`/a#${name}=s3cr3t`)).toBe(`/a#${name}=REDACTED`);
    });

  it.each(["/users/7?tab=a", "/a?monkey=1&zipcode=2&author=me&token=&b", "/a?q=%zz#/orders/12?x=1", "/token/code"])("leaves %s alone", (url) => expect(redactUrl(url)).toBe(url));

  it("hides a login in the address, also inside a message", () => {
    expect(redactUrl('goto "https://me:pw@a.test/x?sid=1" failed, see //b.test')).toBe('goto "https://REDACTED@a.test/x?sid=REDACTED" failed, see //b.test');
  });
});

describe("redactInvalidUrl", () => {
  it.each([
    ["https://me:s3cr3t@a.test:port/x?token=s3cr3t", "https://REDACTED@a.test:port/x?token=REDACTED"],
    // An unescaped character in the password is what makes these invalid.
    ["https://me:s3/cr3t@a.test/x", "https://REDACTED@a.test/x"],
    ["https://me:s3#cr3t@a.test", "https://REDACTED@a.test"],
    ["https://me:s3@cr 3t@a.test:port", "https://REDACTED@a.test:port"],
    ["//me:s3cr3t@a.test", "//REDACTED@a.test"],
    ["1me:s3cr3t@a.test", "REDACTED@a.test"],
    ["/@alice/posts?key=s3cr3t", "/@alice/posts?key=REDACTED"],
    ["not a url", "not a url"],
  ])("%s", (text, expected) => expect(redactInvalidUrl(text)).toBe(expected));

  it("is what httpUrl reports", () => {
    expect(() => httpUrl("https://me:s3/cr3t@a.test/?token=s3cr3t")).toThrow('"https://REDACTED@a.test/?token=REDACTED" is not a valid URL');
  });
});

describe("redactError", () => {
  it("cleans every field in place and passes other values on", () => {
    const error = Object.assign(new TypeError("at https://me:s3cr3t@a.test/"), { log: ["to https://a.test/?token=s3cr3t"] });
    expect(redactError(error)).toBe(error);
    expect([error.message, error.stack, ...error.log].join("\n")).not.toContain("s3cr3t");
    expect(redactError("text")).toBe("text");
  });
});
