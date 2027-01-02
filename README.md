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

run this in a project folder:

```sh
orca
```

the first time, it shows a login screen: claude, chatgpt, or other ways. works over ssh too, orca shows you the steps.
to add another account later, type `/login` in the chat.

from there, just ask orca for whatever, including how to use or change orca itself.

### Use it from your own scripts

```sh
orca ask "what's in this picture?" --image page.png
orca -p "sort my notes" --bubble school --tools memory,notebook --json
```

`orca ask` is just one model call, no tools, no chat. `orca -p` is a real chat, and `--tools` means it can only use what you list. `-` instead of the text reads it from stdin.
