# Chat bots

A bot of your own can write to you in Telegram, Slack or Discord when an action waits. In the chat you can deny the action, or stop everything. You cannot approve there: a button opens the action on [your phone](./phone.md).

You need none of this. The phone app has its own notifications.

We test with fake servers for the three services. We did not test with real accounts.

## What a bot does

A message looks like this:

```text
Waits for your approval: gmail.send
Risk 2: writes, sends or posts. Asked by: the agent.
Read it on your phone before you approve.

[Deny]  [Stop everything]  [Open on your phone]
```

- **Deny** denies this action. It works as in the app, and the audit log says which chat it came from.
- **Stop everything** turns the kill switch on. It also cancels what waits. A call that runs already goes on. To go on, use your phone or the terminal. No chat can turn it off.
- **Open on your phone** opens the action in the approvals app. Without a [phone's address](./phone.md#3-set-the-apps-address), the message has the terminal command instead. On an iPhone, the link opens Safari, not the app on your Home Screen. Open that app yourself to approve.
- Write `stop` to stop everything. Any other text gets the number of waiting actions as its answer.

You get at most three messages every 15 seconds. If more actions wait, you get one message with their number.

## 1. Make a bot

Use a bot for Consent Layer only. Two programs cannot share one: Slack then gives an order to only one of them, and Telegram refuses the second one.

### Telegram

1. Write `/newbot` to `@BotFather` in Telegram, and answer its questions. It gives you a token.
2. Open the chat with your new bot, and press **Start**. A bot cannot write to you before that.

### Slack

You need the right to install an app in your workspace.

1. Open <https://api.slack.com/apps>. Make a new app from this manifest:

   ```json
   {
     "display_information": { "name": "Consent Layer" },
     "features": {
       "app_home": {
         "messages_tab_enabled": true,
         "messages_tab_read_only_enabled": false
       },
       "bot_user": { "display_name": "Consent Layer" }
     },
     "oauth_config": { "scopes": { "bot": ["chat:write", "im:history"] } },
     "settings": {
       "event_subscriptions": { "bot_events": ["message.im"] },
       "interactivity": { "is_enabled": true },
       "socket_mode_enabled": true
     }
   }
   ```

2. Under **Basic Information**, make an app-level token with the scope `connections:write`. It starts with `xapp-`.
3. Install the app in your workspace. Copy the bot token, which starts with `xoxb-`.

### Discord

1. Open <https://discord.com/developers/applications>. Make an application, and copy the token of its bot.
2. Make a server for yourself alone, and add the bot with the scope `bot`. It needs no permission there. Discord lets a bot write to you only if you know each other from a server.

## 2. Make chat.json

The bots answer one person: you. So the file has your user ID in each service, next to the token. Leave out the services that you do not use.

```json
{
  "telegram": { "token": "123456789:AA…", "user": "42424242" },
  "slack": {
    "bot_token": "xoxb-…",
    "app_token": "xapp-…",
    "user": "U0123456789"
  },
  "discord": { "token": "…", "user": "123456789012345678" }
}
```

Write it with an editor to `~/.config/consent-layer/chat.json` (with `XDG_CONFIG_HOME`, to `consent-layer/chat.json` there), and make it private:

```sh
chmod 600 ~/.config/consent-layer/chat.json
```

Then run `~/.config/consent-layer/bin/consent-layer up`. In a checkout, restart the API.

If you do not know your user ID, start with a wrong one: `1` for Telegram and Discord, `U00000000` for Slack. Write something to the bot, and look at [the API's log](./operations.md#logs). It has a line for the first ten strangers after each start:

```json
{
  "ts": "2026-12-28T09:12:44.120Z",
  "level": "warn",
  "event": "chat_ignored",
  "source": "Chat",
  "service": "telegram",
  "user": "42424242"
}
```

Anybody can write to a Telegram bot. Make sure that the time is the time of your message. Put the ID into `chat.json`, and run `up` again.

## 3. Try it

Write `hello` to the bot. It answers with the number of actions that wait.

| The API's log has                                                   | What it means                                                                                                      |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `chat_up`                                                           | The bot listens.                                                                                                   |
| `chat_ignored`                                                      | Somebody else wrote to the bot, or `user` is wrong.                                                                |
| `chat_down` with `HTTP 401`, `HTTP 404`, `invalid_auth` or `(4004)` | The token is wrong.                                                                                                |
| `chat_down` with `HTTP 409`                                         | Another program uses the same Telegram bot. Give each one its own.                                                 |
| `chat_down` with another reason                                     | The service does not answer. The bot tries again, at the latest after five minutes, or when the service allows it. |
| `chat_not_sent`                                                     | A message was lost after three tries. The action still waits.                                                      |

If `chat.json` is wrong, the API does not start. `~/.config/consent-layer/bin/consent-layer doctor` says which field is wrong. It never shows what is in the file.

To remove a bot, delete its part of `chat.json` and run `up`. If you delete the whole file, run `up` at once: the API's container cannot start again without the file that it was made with. Then delete the bot in its service.

## What to know

- **The service can read the messages.** Telegram, Slack and Discord, and the administrators of your Slack workspace, see the name of the action, its risk, who asked, its ID and the address of your approvals app. They never get a parameter, a recipient, the summary line or the name of the agent.
- **An agent that can use your chat account** can read these messages. It can also press **Deny** or write `stop` for you. It cannot approve.
- **Whoever has a token** can write to you as the bot, read the chat and take your orders away. They cannot give an order for you, because the service itself says who wrote. Treat an unexpected link in the chat as you treat one in an email. If a token is lost, make a new one in the service.
- **A chat is no safety net.** If the service is down, you get no message, and an order does not arrive. To stop everything for sure, use the app or the terminal. If the API is off, Telegram keeps your order for up to a day, and it counts when the API starts again.
- **Nothing reaches your computer from outside.** The API opens the connections to the three services itself. There is no webhook and no open port.
- A bot never delays a decision. If it fails, everything else goes on.
