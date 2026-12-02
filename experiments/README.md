# experiments

Where agents test hypotheses: watch picks and items in the lab's queue
([docs/lab.md](../docs/lab.md#the-queue)). Nothing here has to be good, but
each folder starts with a brief written before the code: what's compared
against what, on which domain or trap, measured how, what's expected, and
where the result goes.

    npm run new -- my-idea              # blank experiment
    npm run new -- my-idea --from 01    # fork a lesson to hack on
    npm run retire -- NN                # journal the lesson, delete the code

A folder stops being disposable once a guide, a source's status or a template
candidate cites it. `retire` refuses while anything outside the logs still
names it. Move what's cited somewhere durable first.
