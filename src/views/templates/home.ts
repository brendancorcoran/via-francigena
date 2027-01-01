import html from "./home.html?raw";
import { frNicholasLetterBody } from "./letter-body";

export function homeTemplate(): string {
  return html.replace("<!--FR_NICHOLAS_LETTER_BODY-->", frNicholasLetterBody());
}
