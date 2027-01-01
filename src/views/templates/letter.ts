import html from "./letter.html?raw";
import { frNicholasLetterBody } from "./letter-body";

export function letterTemplate(): string {
  return html.replace("<!--FR_NICHOLAS_LETTER_BODY-->", frNicholasLetterBody());
}
