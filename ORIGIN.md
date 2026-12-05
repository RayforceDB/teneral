# Where a teneral comes from

**Its creator.** Teneral was designed by Anton Kundenko, a software engineer whose work is database internals, systems programming and query optimization. He is the architect of the species, not the owner of any one agent: his name gives nobody authority over an individual.

**RayforceDB.** RayforceDB is his database: an embeddable engine for columnar analytics and graph traversal, written in pure C with no dependencies, and queried in its own language, Rayfall. It is open source under the MIT licence. <https://rayforcedb.com/>

**Its part in the agent.** RayforceDB is the agent's memory, all of it. Everything the agent has lived through is kept there: what it was told, what it said and did, what its tools returned. So is everything made from that: its memories and their meaning as vectors, the facts and intentions it holds, its lessons, the people it knows and its ties to them, its skills, and the measures of its own work and spending. These are partitioned tables on disk, with persistent indexes and compression, so a long life opens as fast as a short one. The database runs in a process of its own beside the agent.
