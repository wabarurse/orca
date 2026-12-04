# Orca

## What it is

Orca is a multi-agent harness focused on managing scope. You talk to an orchestrator that manages subagents for you. It shares context across your chats and makes plugins for the specific work you're doing.

## Ideas

- **Shared memory (bubbles):** chats share a memory tree of decisions, how things work and open questions, plus a notebook and your saved preferences, so a new chat already knows your project and how you like to work.
- **A light orchestrator:** it delegates the real work and compacts its own history in the background, keeping tasks and preferences intact, so long sessions don't run out of room.
- **Isolated workers:** each worker runs on its own git branch and worktree and opens a PR; nothing merges on its own.
- **Plugins on the spot:** orca writes plugins for what you're doing — tools, tabs, background watchers, runners.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/wabarurse/orca/main/install.sh | sh
```

## Log in

```sh
orca login gemini <account name>
orca login openai <account name>
orca login anthropic <account name>
orca login openrouter <account name>
orca login ollama                     # models installed on this device; needs Ollama running
```

For Google subscriptions, install [Google’s Antigravity CLI](https://antigravity.google/docs/install/) (`agy`).

## Then

Run `orca` in a project folder and ask it anything, including how to use orca itself. It has a skill with every orca command, so it can help you from there.

```
                                       #,
                                       ###
                                       ####
                                       #####
                                       ######
                                      ########,
                                ,,################,,,,,
                          ,,#################################,,
                     ,,##########################################,,
                  ,#########################################, ''#####,
               ,#############################################,,   '####,
             ,##################################################,,,,####,
           ,###########''''           ''''###############################
         ,#####''   ,,,,##########,,,,          '''####'''          '####
       ,##' ,,,,###########################,,,                        '##
      ' ,,###''''                  '''############,,,
    ,,##''                                '''############,,,,        ,,,,,,###''
 ,#''                                            '''#######################'''
'                                                          ''''####''''
```
