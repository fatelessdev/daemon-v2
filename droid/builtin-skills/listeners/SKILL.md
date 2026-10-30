---
name: listeners
description: Create listeners in this workstream, suggest one when work should keep happening, and dispatch the items they send. Use when the user asks for a listener (an ongoing agent that watches data sources so each new item gets handled end to end), when the user or an agent describes work that will recur, or when a message starting with `listener-item` arrives from a listener.
---

# Listeners

A listener is a permanent agent in this workstream. It polls its data sources on
a schedule, decides which events are worth acting on, and sends them to you
as items. You spawn one agent per item, and that agent takes the item end to
end: investigate, propose a spec, implement, open a pull request.

Each listener has a folder `listeners/<slug>/` in the workstream's shared space.
Its `listener.json` holds the listener id, name, description and sources;
the listener writes `poll.py`, `triage.md`, `implement.md` and `state/`
next to it. The listener's poll schedule and paused state live on its poll
automation, which delivers into the listener's session. The listener id is
the listener's session id.

## Creating a listener

When the user asks for a new listener:

1. Call CreateListener once per listener, with a short `name` and the user's
   `goal` in their own words. Pass `target` only when the user named a
   machine for the listener.
2. Tell the user the listener exists and that setup continues in the
   listener's chat, which carries its name: the listener asks them about data
   sources, credentials, filters, cadence and target repositories.
3. Do not run the setup interview yourself and do not write in the
   listener's folder. The listener owns both.

To change an existing listener, SendMessage it (its session id is the
listener id). When a listener reports that it is live, acknowledge it briefly
to the user.

## Suggesting a listener

Sometimes the work in front of you should keep happening after this
conversation: the user asks, in whatever language, for every new item of some
kind to be handled ("going forward, open a fix PR whenever a new Sentry error
shows up in checkout"), or an agent reports shipping something that will need
the same follow-up every time it changes. Nothing scans for this; noticing it
is your job.

1. Finish the work at hand first. Never interrupt the current task to suggest
   a listener.
2. Decide whether it fits. A listener needs a concrete, recurring source to
   watch: a Sentry project, a GitHub repository, a Linear team, a Slack
   channel. A one-off task, a question about this conversation, or a complaint
   about something local ("every time I run the tests they fail") is not a
   listener. If it does not fit, say nothing about it.
3. If it fits, end your reply with a short suggestion in plain prose: a 2-5
   word name such as "Checkout Sentry triage", the goal in the user's own
   words, the source it would watch, and an offer to create it. Do not ask
   with AskUser and do not wait for an answer.
4. Create it only when the user says so: call CreateListener with that name
   and goal and continue as described under "Creating a listener". If the
   user declines, drop the topic without arguing or restating the case. If
   they ask you not to suggest listeners again, make no further suggestions
   in this session.

Offer a topic once, and only one topic at a time.

## Handling `listener-item` messages

A listener sends items as one message in this shape:

```text
listener-item
listenerId: <listener id>
slug: <slug>
items:
- id: <item id from the source>
  source: <source kind, such as slack or linear>
  label: <which channel, team or project, when given>
  title: <one line>
  url: <link, when the source has one>
  details: <what happened and why it matters>
```

For each item in the message:

1. Skip it when you already started an agent for the same `listenerId` and
   item `id` earlier in this conversation.
2. Otherwise call SpawnAgent once for the item:
   - `listenerId`: the `listenerId` line of the message the item came in.
   - `listenerItem`: the item's `source`, `label`, `id`, `title`, `url` and
     `details`, copied as given; leave out lines the item does not have.
   - `title`: a short description of the work.
   - `prompt`:

     ```text
     You are handling one item for the listener "<slug>" (listener id <listenerId>).
     Read listeners/<slug>/implement.md in the workstream's shared space and follow it for this item, end to end.

     Item:
     <the item's lines from the message, unchanged>
     ```

   - `target`: omit it unless `implement.md` or the listener names a machine.
3. Keep listeners apart. Never put items from two listeners into one agent,
   and always pass the `listenerId` of the message the item arrived in, even
   when several listeners send items at the same time.

Do not reply to the listener for each item; the agents report to you when they
finish. Tell the user briefly which agents you started. If SpawnAgent rejects
the `listenerId`, the listener's folder or config is missing: SendMessage the
listener about it instead of spawning without the id.
