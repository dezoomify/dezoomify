import { browser } from "wxt/browser";
import { defineUnlistedScript } from "wxt/utils/define-unlisted-script";
import { installSourceReader } from "../src/job/source-reader.ts";

export default defineUnlistedScript(() => installSourceReader(browser.runtime));
