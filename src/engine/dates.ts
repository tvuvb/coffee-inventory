/** Calendar date (YYYY-MM-DD) of an instant in an IANA timezone. Throws RangeError on an invalid zone. */
export function localDateString(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}
