# mongopeek

A small MongoDB browser that runs on your machine. One dependency (the official driver), no build step.

![Pinned databases and connections on the left, a query and its results on the right](screenshot.jpg)

- Browse databases and collections; each collection has its own URL, so use browser tabs
- Pin the databases you use most to the top of the sidebar (saved in the browser)
- Write queries as in the shell: `db.getCollection("users").find({ age: { $gt: 30 } }).sort({ _id: -1 })`
- Supports `find`, `findOne`, `aggregate`, `countDocuments`, `distinct`, `getIndexes` and `explain`. Several queries can sit in the editor; the one at the cursor runs
- Queries are parsed, never executed as JavaScript, so variables and functions don't work
- Table or JSON view; insert, edit and delete documents without changing BSON types

## Run

```sh
git clone https://github.com/mod1e97/mongopeek.git
cd mongopeek
npm install
cp connections.example.json connections.json
npm start
```

Open http://localhost:4321 (set `PORT` to change it). Needs Node 20.19+ and MongoDB 4.2+.

## Connections

Edit `connections.json` and restart. It is ignored by git, because URIs can contain passwords.

| field | |
|---|---|
| `name` | shown in the sidebar |
| `uri` | MongoDB URI. Through an SSH tunnel, keep `directConnection=true`, or the driver will try to reach the replica set members by their internal addresses |
| `readOnly` | writes are allowed **only** if this is `false` |
| `color` | `green` or `red` |
| `hint` | shown when the server can't be reached |

For a tunnel, forward a local port to the remote MongoDB, for example `ssh -N -L 27018:127.0.0.1:27017 my-server`.

## Safety

- Read-only is enforced by the server, including `$out` and `$merge`. It protects against mistakes made here; it doesn't replace a read-only database user.
- Saving writes only the top-level fields you edited, and is refused if they changed since you loaded the document.
- Queries stop after 30 seconds.
- It listens on 127.0.0.1 only and rejects requests from other websites. It has no login: anyone who can run programs on your machine can use it.

## Test

```sh
MONGOPEEK_TEST_URI=mongodb://127.0.0.1:27017 npm test
```

The server tests create and drop their own database. Without the variable, only the parser tests run.

## License

[MIT](LICENSE)
