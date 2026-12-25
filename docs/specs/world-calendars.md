# World calendars

An invented world keeps time its own way. A graph can carry one or more
calendars of any shape. The months, the year, the day and the week are the
world's own, not the Gregorian calendar renamed. Real-history graphs, which
have no calendar, keep the proleptic Gregorian calendar and the viewer's
locale.

The code is `calendar/src/world/`. Its property tests cite these requirements
by number.

## The timeline

**Req 1. One linear timeline.** Every graph stores its times as positions on
one linear axis: a count of milliseconds (an `AxisTime`, see
[deep-time.md](deep-time.md)), held in the existing timestamp fields. Sorting, durations, causal order, time ranges and the timeline's scales
read positions and never need a calendar. A calendar is only a way to name a
position.

**Req 2. Days.** A world's day is the same length for all its calendars:
`dayLength` seconds of the axis (Earth's is 86,400; a set must give it). Axis day *n* starts at
*n* × `dayLength` × 1000 ms. All the world's calendars begin their days at the
same moment.

**Req 3. Range.** A position is an `AxisTime`, a `bigint`, within ±9 × 10¹⁸
ms: about ±285 million years, far beyond a JavaScript `Date`'s ±8.64 × 10¹⁵ ms
(deep-time.md Req 1, 5). A calendar's dates exist within that range, and the
package refuses one it cannot reach.

## A calendar

**Req 4. Year parts.** A year is an ordered list of parts. A part is either a
month, with a name and a length in days, or a run of festival days that belong
to no month (`intercalary`). A calendar has 1 to 100 parts, and each part has
1 to 1,000 days. Every name is distinct, ignoring case and invisible characters.

**Req 5. Leap rules.** A leap rule adds days to a part in some years, or takes
them away: `{ every, offset, part, days }` applies in year *Y* when
(*Y* − `offset`) is a multiple of `every`. Rules add up, so the Gregorian
calendar is three rules: +1 every 4, −1 every 100 and +1 every 400, all applied
to February. A part may never fall below 1 day in any year. The rules repeat
over a cycle (the least common multiple of their `every` values), which may
not exceed 100,000 years.

**Req 6. Epoch.** `epoch` is the axis day on which year 1 begins. Years are
numbered on one line: year 1 begins at the epoch, year 0 is the year before,
and earlier years are negative.

**Req 7. Eras.** Years are shown in eras. Each era has a `label` and the year
`from` which it counts, starting at 1. Years before the first era count back
from it ("40 before AR"). A calendar with no era label shows "Year 312" and
"40 before Year 1". No year is ever shown as 0 or with a minus sign.

**Req 8. Time of day.** A calendar divides the world's day into its own hours,
minutes and seconds: `{ hoursPerDay, minutesPerHour, secondsPerMinute }`,
24/60/60 by default. A time of day is the fraction of the day elapsed, so two
calendars that divide the day differently still agree on every moment.

**Req 9. Weeks.** A calendar may have a week: a cycle of named days, and the
weekday of the epoch. Festival days can be left out of the week (as the Shire
leaves out Midyear's Day), so the week resumes after them.

**Req 10. Notation.** A calendar has templates for a date at day, month and
year precision, for a festival of a single day, and for a time. The defaults
are "{month} {day}, {year}", "{month} {year}", "{year}", "{month}, {year}"
("Midyear's Day, 312 AR") and "{hour}:{minute}". Placeholders are separated
by a space or other text. The weekday is a field
of a date, not part of its notation: a festival day the week leaves out has
none.

## Several calendars

**Req 11. A world's calendar set.** A graph's calendar is a set:
`{ version: 2, dayLength, calendars, primary }`. Every calendar names the same
positions. `primary` is the one shown unless the viewer picks another, and
the one assumed for text that names no calendar. Text one calendar writes is
never a date in another of the set's (Req 14).

**Req 12. Calendars stored before.** A calendar stored in the earlier form
(`{ epochYear, eraLabel, name, monthNames }`, a relabelled Gregorian calendar)
is read as a set holding one Gregorian-shaped calendar, which writes each date
with the same year, month and day as before, in the calendar's notation
("Mar 4, 312 AR") rather than the viewer's locale. An era label or month
names a set cannot hold (a label with a digit) are dropped when it is read,
the rest kept. An import does the same: a graph exported with such a calendar
keeps its years without the names. Given as a new calendar (the API, the
editor, the tools), it is refused.

## An example

A set with one calendar: a year of two months with a festival between them,
which is a day longer every sixth year, in a day of thirty Earth hours. The
CLI takes it with `--calendar-file`, the API as a graph's `calendar`, and the
MCP tools as `calendar`.

```json
{
  "version": 2,
  "dayLength": 108000,
  "primary": "reckoning",
  "calendars": [
    {
      "id": "reckoning",
      "name": "the Reckoning",
      "parts": [
        { "name": "Lowtide", "days": 30 },
        { "name": "Midyear's Day", "days": 1, "intercalary": true },
        { "name": "Longnight", "days": 30 }
      ],
      "leapRules": [{ "every": 6, "part": 1, "days": 1 }],
      "epoch": 0,
      "eras": [{ "label": "AR", "from": 1 }],
      "week": { "days": ["Firstfast", "Netday", "Saltday"], "skipsIntercalary": true },
      "time": { "hoursPerDay": 20, "minutesPerHour": 100, "secondsPerMinute": 100 }
    }
  ]
}
```

A leap rule's `part` is a place in `parts`, counted from 0. Only `leapRules`,
`eras`, `beforeEra`, `week`, `time` and `notation` may be left out of a calendar.
[`vael-calendars.json`](../examples/vael-calendars.json) is a longer one: the
two calendars of the example world, Vael.

## Dates in and out

**Req 13. Conversion.** For every position *t* and every calendar,
`fields(t)` gives the era, year, part, day, weekday and time of day. The start
of those fields is ≤ *t*, and *t* is before the start of the next second.
Every valid set of fields converts to a position and back unchanged. Later
fields give later positions, and no position lacks a date.

**Req 14. Text.** A date written in a calendar's notation, at any precision,
reads back as the date it names: `parse(format(d)) = d`, in its own calendar
and as the only date it names in the world's set. Two rules make that so by
construction: a month's or festival's name holds no digit (which would read
as a day or a year), and each calendar writes its years with words of its own
(its era labels, its name for the years before them, or "Year" when its years
have none), so no calendar's text is a date in another's. A set is also
checked when it is given: a sample of each calendar's dates (every month and festival,
each precision, a time, years before and in each era) is written and read
back, and a set whose text reads as another date, or that another of its
calendars' notations also matches (the same shape, whichever date it would
name there), is refused with the text that collides. Text that names a
day, month or year that does not exist is refused, with the reason; so is an
hour past the day's, and a time that follows its date without a comma, with
the text to write. Other text is refused with an example of a date and of a
date with its time.
Structured input (`{ calendar, era, year, month, day, hour, minute, second }`)
is accepted by the API's event, arc and batch routes, under the same rules as
text (a year past the next era's start is that era's, and is refused); the
CLI and the MCP tools take text.

**Req 15. Periods.** A date at month or year precision names a period. Its
start is the first position in it, and its end the last millisecond before the
next one. Filters and time ranges written in a calendar's notation use these
periods, and so does an end (of an arc, a range) written without a time,
whether a day, a month or a year; a time, even "00:00", names that moment.
The app's filter bounds name periods: a day, a month or a year in the
world's notation (a time there is refused, since a bound written back must
read as itself), or an ISO 8601 date or date and time (a date alone as an end
is its last moment); in a world an ISO month or year is refused, as Req 16
says. The CLI's `--from`/`--to` also take a world date with a time, as that
moment. The API's time ranges (the `startTime` and `endTime` of a query, a body's
`timeRange`, an export's filter) are read the same way: a day, a month or a year
alone is the whole of it, in ISO 8601 or in the world's notation, and in a world
an ISO month or year is refused.

**Req 16. Precision.** A date given as a month or a year is stored at its
period's start, with `datePrecision` recorded, and the calendar it was given
in (`dateCalendar`), and shown at that precision in that calendar: a half-year
of the Tide-count is not the month of the calendar shown that holds its first
day. Every door reads text by one rule (`readWorldTimestamp`): the world's
notation first, then ISO 8601, whose date, month or year alone names a UTC
period; in a world an ISO month or year is refused, being no period of it.
In a graph without a world, year-first text is read too ("312", "44 BCE",
"1871-03-04 14:30", "44-03-15 BCE 9:30"), in UTC at the precision it
states, by every door that takes text alike: the app's event form, the API,
the CLI, the tools, the generator, the review step and the importers (which read a document's
dates with the calendars of the graph it goes into). A minus sign goes only
before ISO 8601's six-digit year ("-000043", 44 BCE): "-0043" or "-43" could
be 43 BCE counted back or 44 BCE as ISO counts, so it is refused, naming
both. Other text is refused,
prose included, never read in the server's zone; only an import still reads
prose a graph stored before.

**Req 17. Axis.** A timeline in a world calendar puts its ticks on that
calendar's round units: years in steps of 1, 2 or 5 × 10ⁿ, months, days,
hours, minutes and seconds, and below a second milliseconds counted from the
second's start, so a domain however narrow has a tick. The ticks lie inside
the domain, in order, and are labelled in the calendar's notation, with every
label distinct. Hours, minutes and seconds step by a number that divides the
calendar's own where it has such (20 hours by 5 or 10, not 12), so the ticks are even across
midnight. A day's first moment is labelled by its date and the ticks after it
by their time alone, which may repeat on another day: a time belongs to the
dated tick before it. A tick in seconds writes its seconds even where the notation's
time leaves them out ("14h30:05"), and one in milliseconds adds those into
the second: as a decimal of it where a second is 1,000 ms ("14:30:05.250"),
and otherwise said as milliseconds, since ".250" of a 1,250 ms second would
read as a quarter of it: the second's start by its time ("14:30:05"), a tick
after it in the same second by the milliseconds alone ("+250ms", which
belongs to the time before it and may repeat in the next second), and a first
tick inside its second by both ("14:30:05+250ms"). No millisecond tick falls
closer than its step to the next second's start, where it would crowd that
second's tick.
Where any tick is a time of day, or there is none, the day or days in view are
named under the axis in the calendar's notation.

**Req 18. Everywhere.** Every surface that shows or accepts a date in a world
graph uses the graph's calendar set: the app, the API, the CLI and MCP tools,
exports and imports, and what a language model is told. A refusal about a
date or an order (a cause after its effect, an arc outside its parent) names
the events by what happened and the dates in the calendar's notation, without
the instant beside them; the last moment of a day is written as that day. An
import whose dates would read as another world's, or a document without
calendars whose dates would go into a world, is allowed with a warning
(`CALENDAR_MISMATCH`), in the preview and in the result.

**Req 19. Another calendar.** Changing, giving or removing the calendars of a
graph that has dates never re-dates it silently. The server counts the stored
dates that would read differently and says so, with examples of each before
and after; without the author's word it changes nothing. The author chooses
what stays: the moments, whose dates then read differently, or the dates as
written, whose moments then move. A written date is kept as the same year of
the same era, the month of the same name, the day and the time; a month or a
year stays one, of the calendar it was given in where the new set still has
it; the last moment of a day stays its last. That is refused, with the
reasons, when the new calendars have no such date, or when a cause would come
after its effect, an arc would end before it starts, or an event or an arc
would leave the arc it is in. Order within one calendar is kept by
construction. Dates of a graph without a world are Gregorian, and are never
kept as a world's, nor a world's as Gregorian. The change is one version, which
records the calendars before and after it: restoring a version brings back the
calendars it had, and a version looked at, compared or exported has its dates
in them. Where the app itself put dates into words, in the sentence of a kept
pressure, it writes them again in the new calendar; a person's words stay.

Nor does a date read with the old calendars land on another date afterwards.
The change holds the graph until it is done; an edit sent meanwhile waits, and
one whose date was read before the change is refused rather than guessed at.
In the app the edits made before the change can no longer be undone one by one
(the version before it can be restored), in every tab, and it says so. Edits
with dates that were waiting for a connection are held until the person chooses
again: the dates as written, the place on the timeline, or neither. A generated
branch or expansion whose dates were read before the change is refused. A form left
open keeps the text typed into it, which is read in the new calendar.

Where the dates were kept as written, the moments of a version from before the
change, or of a branch that did not make it, are other dates now. So an event
whose deletion is undone comes back at the date it had, not the moment, and is
refused where the calendar no longer has that date; a review extracted before
the change is dated in the new calendar in the same way; and two graphs of which
one has moved its dates since they were the same are not merged until both have
the same calendar. A change of names or of the notation alone moves nothing and
stops nothing.
