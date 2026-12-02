# experiments

Where agents test hypotheses: watch picks and items in the lab's queue
([docs/lab.md](../docs/lab.md#the-queue)). Nothing here has to be good, but
each folder starts with a brief written before the code: what's compared
against what, on which domain or trap, measured how, what's expected, and
where the result goes.

    npm run new -- my-idea              # blank experiment
    npm run new -- my-idea --from 01    # fork a lesson to hack on
    npm run retire -- NN                # journal the lesson, delete the code

Every folder here stays disposable. When a guide, a source's status or a
template candidate cites one, it links the folder pinned to a commit
(`…/tree/<sha>/experiments/NN-name`), with link text such as "experiment 02"
rather than the path, so the link still works after the folder is retired.
`retire` refuses while a file outside the logs names the folder by plain path,
or pins it to a commit that doesn't hold it, and prints a pinned link to use.
