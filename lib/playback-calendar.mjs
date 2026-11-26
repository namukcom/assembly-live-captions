const dayLength = 24 * 60 * 60 * 1000;
const maxPause = 3 * 60 * 60 * 1000;

function differentMeeting(previous, next) {
  if (!previous || !next) return false;
  if (previous.schedule_code && next.schedule_code) return previous.schedule_code !== next.schedule_code;
  return Boolean(previous.subject && next.subject && previous.subject !== next.subject);
}

function latestMeeting(meetings, time) {
  let latest;
  for (const meeting of meetings) {
    if (meeting.time <= time && (!latest || latest.time <= meeting.time)) latest = meeting;
  }
  return latest;
}

export function groupPlaybackDays(days, meetingsByDay, captionTimes) {
  const groups = new Map();
  function add(startDay, count, range) {
    if (!groups.has(startDay)) groups.set(startDay, { count: 0, ranges: [] });
    const group = groups.get(startDay);
    group.count += count;
    group.ranges.push(range);
  }

  let previous = null;
  for (const { day, count, valid, first, last } of days) {
    const meetings = meetingsByDay.get(day) ?? [];
    const lastMeeting = latestMeeting(meetings, last);
    let startDay = day;
    let carriedMeeting = null;
    let carried = 0;
    // Only a day's initial run can belong to an earlier meeting day.
    if (previous && valid === count && first !== null && previous.last !== null &&
        first >= previous.last && first - previous.last < maxPause &&
        Date.parse(day) - Date.parse(previous.day) === dayLength) {
      const times = captionTimes(day);
      let lastTime = previous.last;
      let boundary;
      carriedMeeting = previous.meeting;
      for (const time of times) {
        const meeting = latestMeeting(meetings, time);
        const newMeeting = differentMeeting(carriedMeeting, meeting);
        if (time - lastTime >= maxPause || newMeeting) {
          // Keep the new agenda with its captions when it was observed first.
          boundary = newMeeting && meeting.time > lastTime ? meeting.time : time;
          break;
        }
        carriedMeeting = meeting ?? carriedMeeting;
        lastTime = time;
        carried++;
      }
      if (carried > 0) {
        if (carried === count) {
          add(previous.startDay, carried, { day });
          startDay = previous.startDay;
        } else {
          add(previous.startDay, carried, { day, until: boundary });
          add(day, count - carried, { day, from: boundary });
        }
      }
    }
    if (!carried) add(day, count, { day });
    previous = { day, startDay, last: valid === count ? last : null,
      meeting: lastMeeting ?? (carried === count ? carriedMeeting : null) };
  }
  return groups;
}
