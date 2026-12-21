<div align="center">
<h1>orca</h1>
<pre>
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
</pre>
<p><b>An everything agent that manages the work for you</b></p>
</div>

Orca is a multi-agent harness focused on managing scope. You talk to an orchestrator that hands the real work to subagents, shares what it learns across your chats, and writes plugins for the specific work you're doing.

---

## ✨ Features

| Feature | Description |
|---------|-------------|
| 🫧 **Shared memory (bubbles)** | Chats share decisions, how things work, open questions, a notebook and your preferences |
| 🧭 **A light orchestrator** | Delegates the work and compacts its own history in the background, so long sessions don't run out of room |
| 🌿 **Isolated workers** | Each worker gets its own git branch and worktree and opens a PR; nothing merges on its own |
| 🧩 **Plugins on the spot** | Orca writes plugins for what you're doing: tools, tabs, background watchers, runners |

---

## 🚀 Local Setup

### Prerequisites
- macOS or Linux
- [Bun](https://bun.sh) 1.4.2+ and git

### Install

```sh
git clone https://github.com/wabarurse/orca.git
cd orca
./install.sh
```

`install.sh` installs orca into `~/.orca/.runtime/app` (its own clone of main) and puts the `orca` command in `~/.local/bin`, adding that to your PATH. The folder you cloned is only needed for this step. Update later with `orca pull`.

### Log in

```sh
orca login anthropic <account name>          # Claude subscription; add --key for an API key
orca login openai <account name>             # ChatGPT subscription; add --key for an API key
orca login gemini <account name>             # Google subscription
orca login openrouter <account name>         # in the browser; add --key for an API key
orca login ollama [name] [--url <address>]   # Ollama on this device (default http://localhost:11434)
orca login external [name] --url <address>   # OpenAI-compatible server (llama.cpp, vLLM, LM Studio); --key, --context <tokens>
```

For Google subscriptions, install [Google’s Antigravity CLI](https://antigravity.google/docs/install/) (`agy`). For Ollama, keep it running and give it a context window of at least 64k (`OLLAMA_CONTEXT_LENGTH=64000`).

### Run

Run `orca` in a project folder and ask it anything, including how to use orca itself. It has a skill with every orca command, so it can help you from there.

Each terminal tab shows one chat (an orc); a folder can have several. Ctrl+K lists this folder's orcs, most recent first, and typing searches every folder's names, folders and last messages. Enter opens the selected orc in this tab, Ctrl+O in a new terminal tab (tmux or Rex; elsewhere it copies `orca open <id>` for you to paste), Ctrl+N starts a new one, Ctrl+R renames and Ctrl+D deletes. A line above the input names the other orcs waiting on you.